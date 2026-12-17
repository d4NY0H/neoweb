/*
 * geo_shim.c — WebAssembly bridge for the Geolith Neo Geo emulator core.
 *
 * Replaces the Jolly Good API frontend (jg.c) with a flat C ABI the JS SDK
 * drives directly: one geowasm_exec() per frame, a static XRGB framebuffer
 * converted to RGBA for canvas upload, a per-frame int16 audio buffer, and
 * bitmask-based input state polled by the core's input callbacks.
 *
 * Everything here mirrors the wiring in upstream jg.c (input bit semantics,
 * init ordering, mixer setup, special controllers, CD flow) minus SDL/JG
 * dependencies.
 */

#include <dirent.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include <emscripten.h>

#include "geo.h"
#include "geo_cd.h"
#include "geo_disc.h"
#include "geo_vfs.h"
#include "geo_lspc.h"
#include "geo_m68k.h"
#include "geo_mixer.h"
#include "geo_neo.h"
#include "geo_ymfm.h"

#include <speex/speex_resampler.h>

#define KEEPALIVE EMSCRIPTEN_KEEPALIVE

/* ------------------------------------------------------------------ video */

/* XRGB8888 buffer the LSPC renders into: pitch LSPC_WIDTH, LSPC_SCANLINES
   lines maximum (matches upstream vidinfo wmax/hmax). */
static uint32_t vbuf[LSPC_WIDTH * LSPC_SCANLINES];

/* RGBA output for the visible crop, packed w*h, ready for ImageData. */
static uint32_t rgbabuf[LSPC_WIDTH * LSPC_SCANLINES];

/* ------------------------------------------------------------------ audio */

/* Highest output rate geowasm_setup() accepts: the AudioContext sampleRate
   ceiling in Chromium and Firefox. Higher requests are clamped so no buffer
   below can overflow. */
#define SHIM_MAX_SAMPLERATE 768000

/* Upper bound on stereo frames the mixer emits per video frame. The mixer
   produces mixrate / framerate frames with mixrate = rate * 60 / framerate
   (see geowasm_setup); both framerates are above 59 Hz, so dividing by 59
   twice over-estimates, and +2 covers the rounding of mixrate. */
#define SHIM_MAX_FRAME_SAMPS (SHIM_MAX_SAMPLERATE * 60 / 59 / 59 + 2)

/* Per-frame interleaved stereo int16 output from the mixer, sized for
   SHIM_MAX_SAMPLERATE (~26.5k int16 values, 53 KB). */
static int16_t abuf[SHIM_MAX_FRAME_SAMPS * 2];

/* Number of int16 values the mixer produced during the last geo_exec(). */
static size_t audio_samps = 0;

static void shim_mixer_cb(size_t samps) {
    audio_samps = samps;
}

/* Output stage replacing upstream geo_mixer_resamp().

   Upstream mixes CD audio through a fixed `int16_t cddabuf[2048]` in
   geo_mixer.c, i.e. 1024 stereo frames per video frame. A CD system at
   59.6 Hz overflows it for any output rate above ~60.6 kHz (88.2/96/192 kHz
   devices). The core is built unmodified, so the shim installs its own copy
   of the resample-and-mix step through the public `geo_mixer_output` hook,
   with a CD buffer sized for SHIM_MAX_SAMPLERATE. Everything else (YM2610
   rate, speex quality, clamping) matches upstream 0.5.1.

   CDDA pull: upstream pulls one 44.1 kHz CD frame per output frame, which
   is only right at a 44100 Hz output (the jg frontend's fixed rate). At any
   other rate CD music would play at rate/44100 speed (+8.8 % at 48 kHz,
   2.18x at 96 kHz). At 44100 Hz the shim keeps upstream's 1:1 pull, so the
   output stays bit-identical; at other rates it pulls outsamps * 44100 /
   rate CD frames per exec (fractional accumulator), resamples them to the
   output rate with a second speex resampler and mixes them through a small
   FIFO (see shim_cdda_mix). */
static int16_t shim_cddabuf[SHIM_MAX_FRAME_SAMPS * 2];
static SpeexResamplerState *shim_resampler = NULL;
static size_t shim_mixrate = 44100;
static double shim_framerate = FRAMERATE_AES;

/* Upstream's SAMPLERATE_YM2610 (geo_mixer.c, not exported). */
#define SHIM_SAMPLERATE_YM2610 56319

/* Native CDDA rate. */
#define SHIM_SAMPLERATE_CDDA 44100

/* CDDA resampling state, used only when the output rate is not 44100 Hz.
   shim_cdda_fifo holds resampled stereo frames not mixed yet. It is primed
   with shim_cdda_prime frames of silence, a cushion that absorbs the +-1
   frame jitter of the accumulator and of speex's output count, so the mix
   never runs dry (no underrun clicks). The resampler runs every frame in CD
   mode, also on silence, so track start, stop, loop and pause see one
   continuous stream. */
#define SHIM_CDDA_CHUNK 1024
#define SHIM_CDDA_FIFO_FRAMES (SHIM_MAX_FRAME_SAMPS + 256)
static SpeexResamplerState *shim_cdda_resampler = NULL;
static int16_t shim_cdda_in[SHIM_CDDA_CHUNK * 2];
static int16_t shim_cdda_fifo[SHIM_CDDA_FIFO_FRAMES * 2];
static size_t shim_cdda_fifo_len = 0;   /* stereo frames in the FIFO */
static size_t shim_cdda_prime = 0;      /* cushion in stereo frames */
static uint64_t shim_cdda_acc = 0;      /* outsamps * 44100 remainder */
static size_t shim_outrate = SHIM_SAMPLERATE_CDDA; /* device rate */

/* Drop buffered CDDA and restart the resampler: on setup, reset and state
   load, where the core's CDDA position jumps. */
static void shim_cdda_reset(void) {
    if (shim_cdda_resampler)
        speex_resampler_reset_mem(shim_cdda_resampler);
    shim_cdda_acc = 0;
    shim_cdda_fifo_len = shim_cdda_prime;
    memset(shim_cdda_fifo, 0, shim_cdda_prime * 2 * sizeof(int16_t));
}

/* Pull this exec's share of 44.1 kHz CDDA, resample it to the output rate
   and add exactly `outsamps` stereo frames of it into abuf. */
static void shim_cdda_mix(size_t outsamps) {
    shim_cdda_acc += (uint64_t)outsamps * SHIM_SAMPLERATE_CDDA;
    size_t need = (size_t)(shim_cdda_acc / shim_outrate);
    shim_cdda_acc -= (uint64_t)need * shim_outrate;

    while (need) {
        spx_uint32_t n = need > SHIM_CDDA_CHUNK ? SHIM_CDDA_CHUNK : need;
        geo_cd_read_cdda(shim_cdda_in, n);
        need -= n;

        /* Without a CD resampler (init failed) CD audio stays silent, but
           the pull above keeps the CDDA position advancing at the right
           speed. */
        if (!shim_cdda_resampler)
            continue;

        const spx_int16_t *in = shim_cdda_in;
        while (n) {
            spx_uint32_t in_len = n;
            spx_uint32_t out_len = SHIM_CDDA_FIFO_FRAMES - shim_cdda_fifo_len;
            if (!out_len)
                break; /* cannot happen with the cushion sizes used; drop */
            speex_resampler_process_interleaved_int(shim_cdda_resampler,
                in, &in_len, shim_cdda_fifo + shim_cdda_fifo_len * 2,
                &out_len);
            shim_cdda_fifo_len += out_len;
            in += in_len * 2;
            n -= in_len;
            if (!in_len && !out_len)
                break;
        }
    }

    if (!shim_cdda_resampler)
        return;

    size_t avail = shim_cdda_fifo_len < outsamps
        ? shim_cdda_fifo_len : outsamps;
    for (size_t i = 0; i < avail << 1; ++i) {
        int32_t sum = (int32_t)abuf[i] + (int32_t)shim_cdda_fifo[i];
        if (sum > 32767)
            sum = 32767;
        else if (sum < -32768)
            sum = -32768;
        abuf[i] = (int16_t)sum;
    }
    /* A shortfall (should not happen) mixes as silence. */
    shim_cdda_fifo_len -= avail;
    memmove(shim_cdda_fifo, shim_cdda_fifo + avail * 2,
        shim_cdda_fifo_len * 2 * sizeof(int16_t));
}

static void shim_mixer_resamp(size_t in_ym) {
    int16_t *ybuf = geo_ymfm_get_buffer();
    spx_uint32_t insamps = in_ym;
    spx_uint32_t outsamps = shim_mixrate / shim_framerate;

    /* Belt and braces: setup already clamps the rate so this never hits. */
    if (outsamps > SHIM_MAX_FRAME_SAMPS)
        outsamps = SHIM_MAX_FRAME_SAMPS;

    /* Without a resampler (init failed) the YM2610 stays silent; CD audio
       still mixes. */
    if (shim_resampler)
        speex_resampler_process_interleaved_int(shim_resampler,
            (spx_int16_t*)ybuf, &insamps, (spx_int16_t*)abuf, &outsamps);
    else
        memset(abuf, 0, (size_t)outsamps * 2 * sizeof(int16_t));

    if (ngsys.cdmode && shim_outrate != SHIM_SAMPLERATE_CDDA) {
        shim_cdda_mix(outsamps);
    }
    else if (ngsys.cdmode) {
        geo_cd_read_cdda(shim_cddabuf, outsamps);
        for (size_t i = 0; i < outsamps << 1; ++i) {
            int32_t sum = (int32_t)abuf[i] + (int32_t)shim_cddabuf[i];
            if (sum > 32767)
                sum = 32767;
            else if (sum < -32768)
                sum = -32768;
            abuf[i] = (int16_t)sum;
        }
    }

    shim_mixer_cb(outsamps << 1);
}

/* ------------------------------------------------------------------ input */

/* Input device modes, mirroring jg.c's "input" setting. */
#define INPUT_MODE_AUTO     0
#define INPUT_MODE_JS       1
#define INPUT_MODE_MAHJONG  2
#define INPUT_MODE_4P       3

/* Active-high button masks set from JS. Meaning depends on the active device:
   Joystick (per player):
     bit 0..3 = up/down/left/right, bit 4..7 = A/B/C/D,
     bit 8 = start, bit 9 = select.
   Mahjong (player 1): bit 0..20 = A..N, Pon, Chi, Kan, Reach, Ron,
     Select, Start (jg_neogeo defs order).
   V-Liner (player 1): bit 0..10 = Up, Down, Left, Right, Big, Small, D-Up,
     Start, Operator, ClearCredit, HopperOut.
   Irritating Maze (player 1): bit 0..3 = LeftA/LeftB/RightA/RightB,
     bit 4 = Start. Trackball via geowasm_input_axis(). */
static uint32_t input_btn[4] = { 0, 0, 0, 0 };

/* Active-high system mask: bit 0 coin1, 1 coin2, 2 service, 3 test. */
static uint32_t input_sys = 0;

/* Relative trackball deltas for the current frame (Irritating Maze). */
static int32_t axis_x = 0;
static int32_t axis_y = 0;
static int32_t trackball_x = 0;
static int32_t trackball_y = 0;

/* Memory card emulation flags (mirrors jg.c settings defaults). */
static uint32_t memcard_inserted = 1;
static uint32_t memcard_wp = 0;

/* DIP switch state (freeplay bit 0x40, setting mode bit 0x01). */
static uint32_t dip_freeplay = 0;
static uint32_t dip_settingmode = 0;

/* Hardwired DIP bits selected by the input mode (mahjong 0x04, 4P 0x02). */
static unsigned dipswitches = 0;

/* Coin slot 3/4 bits for REG_STATUS_A (set high on MVS, see jg.c). */
static unsigned coins34 = 0x00;

/* Setup parameters remembered for input-mode wiring after ROM load. */
static int cfg_system = SYSTEM_MVS;
static int cfg_region = REGION_US;
static int cfg_unihw = SYSTEM_MVS;
static int cfg_input_mode = INPUT_MODE_AUTO;

/* Lowest geo_loglevel that reaches the console. GEO_LOG_DBG is per-write
   tracing (REG_NOSHADOW and friends) that floods devtools and costs a
   fd_write round trip per line, so it is off unless asked for. */
static int cfg_loglevel = GEO_LOG_INF;

/* Controller port poll: active-low hardware bits from active-high JS mask. */
static unsigned shim_poll_js(unsigned port) {
    unsigned b = 0xff;
    uint32_t m = input_btn[port & 3];

    if (m & 0x01) b &= ~(1 << 0); /* Up */
    if (m & 0x02) b &= ~(1 << 1); /* Down */
    if (m & 0x04) b &= ~(1 << 2); /* Left */
    if (m & 0x08) b &= ~(1 << 3); /* Right */
    if (m & 0x10) b &= ~(1 << 4); /* A */
    if (m & 0x20) b &= ~(1 << 5); /* B */
    if (m & 0x40) b &= ~(1 << 6); /* C */
    if (m & 0x80) b &= ~(1 << 7); /* D */

    return b;
}

/* Neo Geo Joystick via NEO-FTC1B 4-player extension (2 players per cabinet).
   The port argument is the cabinet; output pin 1 selects which player's
   controls are read, pin 3 injects A/B presses (see upstream jg.c). */
static unsigned shim_poll_js_ftc1b(unsigned port) {
    unsigned b = 0xff;

    uint8_t output = geo_m68k_reg_poutput();
    port = (port << 1) + (output & 0x01);

    if (output & 0x04)
        b &= ~(1 << (4 | (output & 0x01)));

    uint32_t m = input_btn[port & 3];
    if (m & 0x01) b &= ~(1 << 0);
    if (m & 0x02) b &= ~(1 << 1);
    if (m & 0x04) b &= ~(1 << 2);
    if (m & 0x08) b &= ~(1 << 3);
    if (m & 0x10) b &= ~(1 << 4);
    if (m & 0x20) b &= ~(1 << 5);
    if (m & 0x40) b &= ~(1 << 6);
    if (m & 0x80) b &= ~(1 << 7);

    return b;
}

/* Neo Geo Mahjong Controller: three banks selected via output pins. */
static unsigned shim_poll_mahjong(unsigned port) {
    unsigned b = 0xff;

    if (port)
        return b;

    uint8_t output = geo_m68k_reg_poutput();
    uint32_t m = input_btn[0];

    if (output & 0x01) {
        for (unsigned i = 0; i < 7; ++i) {
            if (m & (1u << i)) b &= ~(1 << i);
        }
    }
    if (output & 0x02) {
        for (unsigned i = 0; i < 7; ++i) {
            if (m & (1u << (i + 7))) b &= ~(1 << i);
        }
    }
    if (output & 0x04) {
        for (unsigned i = 0; i < 5; ++i) {
            if (m & (1u << (i + 14))) b &= ~(1 << i);
        }
    }

    return b;
}

/* V-Liner play buttons: bits 0..7 map directly. */
static unsigned shim_poll_vliner(unsigned port) {
    unsigned b = 0xff;
    uint32_t m = input_btn[port & 3];
    for (unsigned i = 0; i < 8; ++i) {
        if (m & (1u << i)) b &= ~(1 << i);
    }
    return b;
}

/* The Irritating Maze: trackball counters on port 0, buttons on port 1. */
static unsigned shim_poll_irrmaze(unsigned port) {
    unsigned b = 0xff;

    if (port == 0) {
        uint8_t output = geo_m68k_reg_poutput();
        if (output & 0x01) {
            trackball_y -= axis_y;
            b = (uint8_t)(trackball_y / 8192);
        }
        else {
            trackball_x -= axis_x;
            b = (uint8_t)(trackball_x / 8192);
        }
    }
    else {
        uint32_t m = input_btn[0];
        if (m & 0x01) b &= ~0x10; /* Left A */
        if (m & 0x02) b &= ~0x20; /* Left B */
        if (m & 0x04) b &= ~0x40; /* Right A */
        if (m & 0x08) b &= ~0x80; /* Right B */
    }

    return b;
}

static unsigned shim_poll_none(unsigned port) {
    (void)port;
    return 0xff;
}

/* REG_STATUS_A: coin slots and service button (active low). */
static unsigned shim_poll_stat_a(void) {
    unsigned c = 0x07;

    if (input_sys & 0x01) c &= 0x06; /* Coin 1 */
    if (input_sys & 0x02) c &= 0x05; /* Coin 2 */
    if (input_sys & 0x04) c &= 0x03; /* Service */

    c |= coins34;

    return c;
}

static unsigned shim_poll_stat_a_vliner(void) {
    return 0x07;
}

static unsigned memcard_stat_bits(void) {
    unsigned s = 0;
    if (memcard_inserted) {
        if (memcard_wp) s |= 0x40;
    }
    else {
        s |= 0x30;
    }
    return s;
}

/* REG_STATUS_B: P1/P2 Start+Select, memory card status. */
static unsigned shim_poll_stat_b(void) {
    unsigned s = 0x0f | memcard_stat_bits();

    if (input_btn[0] & 0x200) s &= 0x0d; /* P1 Select */
    if (input_btn[0] & 0x100) s &= 0x0e; /* P1 Start */
    if (input_btn[1] & 0x200) s &= 0x07; /* P2 Select */
    if (input_btn[1] & 0x100) s &= 0x0b; /* P2 Start */

    return s;
}

/* Start bits for the 4-player extension board (players muxed per cabinet). */
static unsigned shim_poll_stat_b_ftc1b(void) {
    unsigned s = 0x0f | memcard_stat_bits();

    if (geo_m68k_reg_poutput() & 0x01) { /* Players 2/4 */
        if (input_btn[1] & 0x100) s &= 0x0e;
        if (input_btn[3] & 0x100) s &= 0x0b;
    }
    else { /* Players 1/3 */
        if (input_btn[0] & 0x100) s &= 0x0e;
        if (input_btn[2] & 0x100) s &= 0x0b;
    }
    return s;
}

static unsigned shim_poll_stat_b_mahjong(void) {
    unsigned s = 0x0f | memcard_stat_bits();

    if (cfg_system == SYSTEM_AES) {
        if (geo_m68k_reg_poutput() & 0x04)
            s &= 0x0d;
    }

    if (input_btn[0] & (1u << 19)) s &= 0x0d; /* Select */
    if (input_btn[0] & (1u << 20)) s &= 0x0e; /* Start */

    return s;
}

static unsigned shim_poll_stat_b_vliner(void) {
    return 0x0f | memcard_stat_bits();
}

static unsigned shim_poll_stat_b_irrmaze(void) {
    unsigned s = 0x0f | memcard_stat_bits();

    if (input_btn[0] & 0x10) s &= ~0x01; /* Start */
    return s;
}

/* Test button, slot type. */
static unsigned shim_poll_systype(void) {
    unsigned t = 0xc0;
    if (input_sys & 0x08) /* Test */
        t &= 0x40;
    return t;
}

/* MVS DIP switches (active low). */
static unsigned shim_poll_dipsw(void) {
    unsigned d = 0xff;

    if (dip_freeplay)
        d &= ~0x40;
    if (dip_settingmode)
        d &= ~0x01;

    return d & ~dipswitches;
}

/* V-Liner system buttons. */
static unsigned shim_poll_sys_vliner(void) {
    unsigned b = 0xff;
    uint32_t m = input_btn[0];

    if (input_sys & 0x01) b &= ~(1 << 0); /* Coin 1 */
    if (input_sys & 0x02) b &= ~(1 << 1); /* Coin 2 */

    if (m & (1u << 8))  b &= ~(1 << 4);  /* Operator Menu */
    if (m & (1u << 9))  b &= ~(1 << 5);  /* Clear Credit */
    if (m & (1u << 10)) b &= ~(1 << 7);  /* Hopper Out */

    return b;
}

static unsigned shim_poll_sys_none(void) {
    return 0xff;
}

/* Wire input callbacks for the effective device set, mirroring jg.c's
   geo_params_input(). Called at setup and again after ROM load (when the
   .neo database flags for special controllers become known). */
static void shim_params_input(void) {
    uint32_t dbflags = geo_neo_flags();
    dipswitches = 0;

    geo_input_set_callback(0, shim_poll_js);
    geo_input_set_callback(1, shim_poll_js);
    geo_input_sys_set_callback(0, shim_poll_stat_a);
    geo_input_sys_set_callback(1, shim_poll_stat_b);
    geo_input_sys_set_callback(2, shim_poll_systype);
    geo_input_sys_set_callback(3, shim_poll_dipsw);
    geo_input_sys_set_callback(4, shim_poll_sys_none);

    if ((cfg_input_mode == INPUT_MODE_MAHJONG) ||
        ((dbflags & GEO_DB_MAHJONG) && cfg_input_mode == INPUT_MODE_AUTO)) {
        dipswitches |= 0x04; /* Mahjong mode */
        geo_input_set_callback(0, shim_poll_mahjong);
        geo_input_set_callback(1, shim_poll_none);
        geo_input_sys_set_callback(1, shim_poll_stat_b_mahjong);
    }
    else if (dbflags & GEO_DB_IRRMAZE) {
        if (cfg_system == SYSTEM_MVS) {
            geo_input_set_callback(0, shim_poll_irrmaze);
            geo_input_set_callback(1, shim_poll_irrmaze);
            geo_input_sys_set_callback(1, shim_poll_stat_b_irrmaze);
        }
        else {
            geo_log(GEO_LOG_WRN, "The Irritating Maze needs MVS mode (or the "
                "Universe BIOS joystick cheat)\n");
        }
    }
    else if (dbflags & GEO_DB_VLINER) {
        geo_input_set_callback(0, shim_poll_vliner);
        geo_input_set_callback(1, shim_poll_none);
        geo_input_sys_set_callback(0, shim_poll_stat_a_vliner);
        geo_input_sys_set_callback(1, shim_poll_stat_b_vliner);
        geo_input_sys_set_callback(4, shim_poll_sys_vliner);
    }
    else if (cfg_input_mode == INPUT_MODE_4P && cfg_system == SYSTEM_MVS &&
        (cfg_region == REGION_AS || cfg_region == REGION_JP)) {
        dipswitches |= 0x02; /* Four Player mode */
        geo_input_set_callback(0, shim_poll_js_ftc1b);
        geo_input_set_callback(1, shim_poll_js_ftc1b);
        geo_input_sys_set_callback(1, shim_poll_stat_b_ftc1b);
    }
}

/* -------------------------------------------------------------------- log */

static void shim_log(int level, const char *fmt, ...) {
    char line[512];
    va_list va;

    if (level < cfg_loglevel)
        return; /* before vsnprintf: the formatting is the expensive part */

    va_start(va, fmt);
    vsnprintf(line, sizeof(line), fmt, va);
    va_end(va);

    if (level >= GEO_LOG_WRN)
        fprintf(stderr, "[geolith:%d] %s", level, line);
    else
        printf("[geolith:%d] %s", level, line);
}

/* ---------------------------------------------------------------- exports */

/* Configure and initialize the core. Mirrors the jg_game_load() ordering:
   region/system → adpcm → mixer rate/init → palette → geo_init.

   `system` accepts all geo.h SYSTEM_* values including the CD variants
   (CDF=3, CDT=4, CDZ=5, CDU=6). `unihw` (SYSTEM_AES or SYSTEM_MVS) selects
   which hardware the Universe BIOS should detect.

   `samplerate` is the AudioContext's output rate. The core's YM2610 rate
   constant (56319 ≈ rate * 60/framerate) bakes in a 60Hz frame assumption,
   so the mixer emits rate/60 stereo frames per exec; requesting
   samplerate * 60/framerate makes each exec produce samplerate/framerate
   device frames — exactly one video frame's worth of audio (this mirrors
   upstream jg.c's SAMPLERATE_ADJUSTED).

   Rates above SHIM_MAX_SAMPLERATE are clamped (wrong pitch, but no buffer
   overrun); no browser hands out such an AudioContext. */
KEEPALIVE void geowasm_setup(int system, int region, int samplerate,
    int unihw) {
    /* Match geo_mixer_init(): only MVS/UNI run at the MVS rate; AES and all
       CD systems use the AES rate. */
    double framerate = (system == SYSTEM_MVS || system == SYSTEM_UNI)
        ? FRAMERATE_MVS : FRAMERATE_AES;
    if (samplerate > SHIM_MAX_SAMPLERATE) {
        fprintf(stderr, "[geolith-shim] sample rate %d Hz above %d Hz, "
            "clamped\n", samplerate, SHIM_MAX_SAMPLERATE);
        samplerate = SHIM_MAX_SAMPLERATE;
    }
    else if (samplerate < 1) {
        fprintf(stderr, "[geolith-shim] invalid sample rate %d Hz, "
            "using 48000 Hz\n", samplerate);
        samplerate = 48000;
    }
    size_t mixrate = (size_t)((double)samplerate * 60.0 / framerate + 0.5);

    cfg_system = system;
    cfg_region = region;
    cfg_unihw = unihw;

    geo_log_set_callback(shim_log);

    geo_set_region(region);
    geo_set_system(system);
    geo_set_adpcm_wrap(1);

    geo_mixer_set_rate(mixrate);
    geo_mixer_init();
    geo_mixer_set_buffer(abuf);
    geo_mixer_set_callback(shim_mixer_cb);

    /* Swap in the shim's output stage (see shim_mixer_resamp) and free the
       upstream resampler it no longer uses. Nothing else in the core resets
       geo_mixer_output; only geo_mixer_set_raw() would, and the shim never
       calls it. */
    geo_mixer_deinit();
    if (shim_resampler)
        speex_resampler_destroy(shim_resampler);
    int spx_err = 0;
    shim_resampler = speex_resampler_init(2, SHIM_SAMPLERATE_YM2610,
        (spx_uint32_t)mixrate, 7, &spx_err);
    if (!shim_resampler)
        fprintf(stderr, "[geolith-shim] speex_resampler_init failed (%d)\n",
            spx_err);
    shim_mixrate = mixrate;
    shim_framerate = framerate;

    /* CDDA resampler (see shim_cdda_mix): 44.1 kHz to the device rate, at
       the same speex quality as the YM2610 path. The cushion covers one
       input frame of accumulator jitter in output frames, twice, plus four
       frames for speex's own rounding. */
    if (shim_cdda_resampler) {
        speex_resampler_destroy(shim_cdda_resampler);
        shim_cdda_resampler = NULL;
    }
    shim_outrate = (size_t)samplerate;
    shim_cdda_prime = 0;
    if (shim_outrate != SHIM_SAMPLERATE_CDDA) {
        shim_cdda_resampler = speex_resampler_init(2, SHIM_SAMPLERATE_CDDA,
            (spx_uint32_t)shim_outrate, 7, &spx_err);
        if (!shim_cdda_resampler)
            fprintf(stderr, "[geolith-shim] CDDA speex_resampler_init failed "
                "(%d), CD audio muted\n", spx_err);
        shim_cdda_prime = 2 * ((shim_outrate + SHIM_SAMPLERATE_CDDA - 1) /
            SHIM_SAMPLERATE_CDDA) + 4;
    }
    shim_cdda_reset();

    geo_mixer_output = &shim_mixer_resamp;

    geo_lspc_set_palette(0); /* resistor network palette */
    geo_lspc_set_buffer(vbuf);

    geo_init();
    geo_set_region(region);

    shim_params_input();

    /* Geolith never drives MVS coin slots 3/4; their active-low REG_STATUS_A
       bits must idle high on MVS-like hardware (see upstream jg.c). */
    if (system == SYSTEM_MVS ||
        (system == SYSTEM_UNI && unihw == SYSTEM_MVS))
        coins34 = 0x18;
    else
        coins34 = 0x00;
}

/* Load a MAME-format BIOS zip (aes.zip / neogeo.zip / neocd*.zip) from
   memory. The zip is extracted to the core's own heap; the caller may free
   `data` afterwards. Returns 1 on success. */
KEEPALIVE int geowasm_load_bios(void *data, size_t size) {
    return geo_bios_load_mem(data, size);
}

/* Load an auxiliary BIOS zip: irrmaze.zip (The Irritating Maze, supplies
   236-bios.sp1). Returns 1 on success. */
KEEPALIVE int geowasm_load_bios_aux(void *data, size_t size) {
    return geo_bios_load_mem_aux(data, size);
}

/* Why the last geowasm_load_rom() call refused the image before the core saw
   it. Read through geowasm_load_rom_error() so the SDK can name the reason. */
#define SHIM_NEO_OK 0
#define SHIM_NEO_NOT_NEO 1   /* shorter than the header or no NEO\1 magic */
#define SHIM_NEO_TRUNCATED 2 /* header promises more ROM data than present */
static int shim_neo_error = SHIM_NEO_OK;

/* .neo layout (upstream geo_neo.c, 0.5.1): a 4096-byte header with the magic
   'N' 'E' 'O' 0x01 and six little-endian uint32 region sizes at offsets 4-27
   (P, S, M1, V1, V2, C), followed by the regions back to back. Upstream
   geo_neo_load ignores `size` and aliases every region into the buffer, so a
   truncated file made the core read past the end of it. */
#define SHIM_NEO_HEADER_SIZE 4096u

static uint32_t shim_read32le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
        ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int shim_neo_check(const uint8_t *data, size_t size) {
    if (!data || size < SHIM_NEO_HEADER_SIZE ||
        data[0] != 'N' || data[1] != 'E' || data[2] != 'O' || data[3] != 0x01)
        return SHIM_NEO_NOT_NEO;
    /* Six uint32 values summed in 64 bits cannot wrap (max ~2^34.6), unlike
       size_t, which is 32 bits in wasm32. A single V ROM (V2 size 0) is
       aliased by the core as V2, so it adds nothing here either. */
    uint64_t need = SHIM_NEO_HEADER_SIZE;
    for (size_t off = 4; off <= 24; off += 4)
        need += shim_read32le(data + off);
    if (need > (uint64_t)size)
        return SHIM_NEO_TRUNCATED;
    return SHIM_NEO_OK;
}

/* Load a .neo cartridge image. The core aliases ROM regions directly into
   `data`, so the buffer must remain allocated for the whole session.
   Re-wires input callbacks afterwards (special-controller flags become
   known here). Returns 1 on success; on 0, geowasm_load_rom_error() says
   whether the shim refused the image (and why) or the core did. */
KEEPALIVE int geowasm_load_rom(void *data, size_t size) {
    shim_neo_error = shim_neo_check((const uint8_t *)data, size);
    if (shim_neo_error != SHIM_NEO_OK)
        return 0;
    int ret = geo_neo_load(data, size);
    if (ret)
        shim_params_input();
    return ret;
}

/* Reason for the last refused geowasm_load_rom(): 0 none (or the core itself
   refused a well-formed image), 1 not a .neo file, 2 truncated. */
KEEPALIVE int geowasm_load_rom_error(void) {
    return shim_neo_error;
}

/* Database flags of the loaded game (mahjong/irrmaze/vliner specials). */
KEEPALIVE uint32_t geowasm_neo_flags(void) {
    return geo_neo_flags();
}

/* ------------------------------------------------------------------ CD */

/* ------------------------------------------------------- VFS (disc files)

   The host installs synchronous file callbacks backed by the user's
   File/Blob objects (FileReaderSync in a worker). The core reads the cue and
   tracks through geo_vfs_*; nothing is staged into MEMFS. Paths are virtual
   ("/disc/game.cue") and resolved by the host table. */

EM_JS(int, geowasm_vfs_js_open, (const char *path, int mode), {
    const vfs = globalThis.__neowebVfs;
    if (!vfs || !vfs.files || mode !== 0) return 0;
    const key = vfs.normalize(UTF8ToString(path));
    const blob = vfs.files.get(key);
    if (!blob) return 0;
    const id = vfs.next++;
    vfs.handles.set(id, { blob, pos: 0, size: blob.size });
    if (vfs.debug) {
        vfs.debug.opens++;
    }
    return id;
});

EM_JS(int, geowasm_vfs_js_close, (int id), {
    const vfs = globalThis.__neowebVfs;
    if (!vfs || !vfs.handles.has(id)) return -1;
    const h = vfs.handles.get(id);
    if (vfs.buffered) vfs.buffered = vfs.buffered.filter((other) => other !== h);
    vfs.handles.delete(id);
    return 0;
});

EM_JS(int, geowasm_vfs_js_read, (int id, void *ptr, int len), {
    const vfs = globalThis.__neowebVfs;
    const h = vfs ? vfs.handles.get(id) : null;
    if (!h || len <= 0) {
        if (vfs && vfs.debug) vfs.debug.errors++;
        return -1;
    }
    const start = h.pos;
    const end = Math.min(start + len, h.size);
    const n = end - start;
    if (n <= 0) return 0;

    // 1 MB read-ahead: the CD BIOS reads sectors in small bursts, and one
    // synchronous FileReaderSync per burst is needlessly expensive.
    const chunk = 1 << 20;
    // Multi-file discs keep one handle per track open, so only the few most
    // recently refilled handles may hold a buffer.
    if (!h.buf || start < h.bufStart || end > h.bufEnd) {
        const readEnd = Math.min(h.size, start + Math.max(chunk, len));
        try {
            h.buf = new Uint8Array(
                new FileReaderSync().readAsArrayBuffer(h.blob.slice(start, readEnd)));
        } catch (e) {
            if (vfs.debug) vfs.debug.errors++;
            console.error('neoweb vfs: read failed', e);
            return -1;
        }
        h.bufStart = start;
        h.bufEnd = readEnd;
        const buffered = (vfs.buffered || []).filter((other) => other !== h);
        buffered.push(h);
        while (buffered.length > 4) buffered.shift().buf = null;
        vfs.buffered = buffered;
        if (vfs.debug) vfs.debug.fileReads++;
    }

    const off = start - h.bufStart;
    new Uint8Array(wasmMemory.buffer).set(h.buf.subarray(off, off + n), ptr);
    h.pos = end;
    if (vfs.debug) {
        vfs.debug.reads++;
        vfs.debug.bytes += n;
    }
    return n;
});

EM_JS(int, geowasm_vfs_js_seek, (int id, double offset, int origin), {
    const vfs = globalThis.__neowebVfs;
    const h = vfs ? vfs.handles.get(id) : null;
    if (!h) return -1;
    let pos;
    if (origin === 1) pos = h.pos + offset;
    else if (origin === 2) pos = h.size + offset;
    else pos = offset;
    if (pos < 0 || pos > 0x7fffffff) return -1;
    h.pos = pos;
    if (vfs.debug) {
        vfs.debug.seeks++;
    }
    return pos;
});

EM_JS(int, geowasm_vfs_js_tell, (int id), {
    const vfs = globalThis.__neowebVfs;
    const h = vfs ? vfs.handles.get(id) : null;
    return h ? h.pos : -1;
});

EM_JS(int, geowasm_vfs_js_size, (int id), {
    const vfs = globalThis.__neowebVfs;
    const h = vfs ? vfs.handles.get(id) : null;
    return h ? h.size : -1;
});

EM_JS(int, geowasm_vfs_js_resolve, (char *out, int outsz, const char *base,
    const char *rel), {
    const vfs = globalThis.__neowebVfs;
    if (!vfs || !vfs.normalize || !rel) return 0;
    const relPath = UTF8ToString(rel);
    let path;
    const sep = String.fromCharCode(92);
    if (relPath[0] === '/' || relPath[0] === sep ||
        (relPath[1] === ':' && (relPath[2] === '/' || relPath[2] === sep))) {
        path = relPath;
    } else {
        const basePath = UTF8ToString(base);
        const cut = Math.max(basePath.lastIndexOf('/'), basePath.lastIndexOf(sep));
        path = (cut >= 0 ? basePath.slice(0, cut + 1) : '') + relPath;
    }
    const resolved = vfs.normalize(path);
    if (lengthBytesUTF8(resolved) + 1 > outsz) return 0;
    stringToUTF8(resolved, out, outsz);
    return 1;
});

static void *shim_vfs_open(const char *path, unsigned mode) {
    int id = geowasm_vfs_js_open(path, (int)mode);
    return id > 0 ? (void *)(intptr_t)id : NULL;
}

static int shim_vfs_close(void *file) {
    return geowasm_vfs_js_close((int)(intptr_t)file);
}

static int64_t shim_vfs_read(void *file, void *data, int64_t len) {
    if (len < 0 || len > 0x7fffffff) return -1;
    return geowasm_vfs_js_read((int)(intptr_t)file, data, (int)len);
}

static int64_t shim_vfs_write(void *file, const void *data, int64_t len) {
    (void)file;
    (void)data;
    (void)len;
    return -1;
}

static int64_t shim_vfs_seek(void *file, int64_t offset, int origin) {
    if (offset < -0x7fffffffLL || offset > 0x7fffffffLL) return -1;
    return geowasm_vfs_js_seek((int)(intptr_t)file, (double)offset, origin);
}

static int64_t shim_vfs_tell(void *file) {
    return geowasm_vfs_js_tell((int)(intptr_t)file);
}

static int64_t shim_vfs_size(void *file) {
    return geowasm_vfs_js_size((int)(intptr_t)file);
}

static int shim_vfs_resolve(char *out, size_t outsz, const char *base,
    const char *rel) {
    if (outsz > 0x7fffffff) outsz = 0x7fffffff;
    return geowasm_vfs_js_resolve(out, (int)outsz, base, rel);
}

static const geo_vfs_t shim_vfs = {
    shim_vfs_open,
    shim_vfs_close,
    shim_vfs_read,
    shim_vfs_write,
    shim_vfs_seek,
    shim_vfs_tell,
    shim_vfs_size,
    shim_vfs_resolve
};

/* Install the host VFS table; must run before geo_disc_open(). */
KEEPALIVE void geowasm_vfs_install(void) {
    geo_vfs_set_callbacks(&shim_vfs);
}

/* Restore the built-in stdio implementation. */
KEEPALIVE void geowasm_vfs_uninstall(void) {
    geo_vfs_set_callbacks(NULL);
}

/* Open a cue sheet that lives in the host VFS, then finish CD bring-up. */
KEEPALIVE int geowasm_disc_open_vfs(const char *cuepath) {
    if (!cuepath || !cuepath[0]) return 0;
    if (!geo_disc_open(cuepath)) return 0;
    geo_cd_postload();
    return 1;
}

/* Open a disc image previously unpacked to /disc/ (pass the cue basename,
   e.g. "game.cue") and finalize CD bring-up. Returns 1 on success. */
KEEPALIVE int geowasm_disc_open(const char *cuename) {
    char path[512];
    snprintf(path, sizeof(path), "/disc/%s", cuename);
    if (!geo_disc_open(path))
        return 0;
    geo_cd_postload();
    return 1;
}

/* Find the first .cue in /disc/ and open it. Returns 1 on success. */
KEEPALIVE int geowasm_disc_open_auto(void) {
    DIR *dir = opendir("/disc");
    if (!dir)
        return 0;

    char cuename[256] = { 0 };
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        const char *dot = strrchr(ent->d_name, '.');
        if (dot && !strcasecmp(dot, ".cue")) {
            snprintf(cuename, sizeof(cuename), "%s", ent->d_name);
            break;
        }
    }
    closedir(dir);

    if (!cuename[0]) {
        geo_log(GEO_LOG_ERR, "No .cue file found in disc image\n");
        return 0;
    }
    return geowasm_disc_open(cuename);
}

/* Whether the core decoded a CD data sector during the last frame. */
KEEPALIVE int geowasm_cd_sector_decoded(void) {
    return geo_cd_sector_decoded_this_frame();
}

/* Clear the per-frame "sector decoded" flag before running a frame. */
KEEPALIVE void geowasm_cd_clear_sector_decoded(void) {
    geo_cd_clear_sector_decoded();
}

/* Power-on reset. Call after BIOS+ROM/disc are loaded (the 68K fetches its
   reset vectors from mapped ROM). */
KEEPALIVE void geowasm_reset(int hard) {
    trackball_x = trackball_y = 0;
    geo_reset(hard);
    shim_cdda_reset();
}

/* Run one frame. Returns the number of int16 audio values now in abuf. */
KEEPALIVE int geowasm_exec(void) {
    audio_samps = 0;
    geo_exec();
    return (int)audio_samps;
}

/* Skip rendering for frames the host will not display (catch-up frames). */
KEEPALIVE void geowasm_skip_render(int skip) {
    geo_lspc_set_skip_render((unsigned)skip);
}

/* Convert the visible crop of the XRGB frame to packed RGBA and return it. */
KEEPALIVE uint8_t* geowasm_frame_rgba(int x, int y, int w, int h) {
    uint32_t *dst = rgbabuf;
    for (int line = 0; line < h; ++line) {
        const uint32_t *src = &vbuf[(y + line) * LSPC_WIDTH + x];
        for (int col = 0; col < w; ++col) {
            uint32_t v = src[col];
            dst[col] = 0xff000000u |            /* A */
                ((v & 0x000000ffu) << 16) |     /* B */
                (v & 0x0000ff00u) |             /* G */
                ((v >> 16) & 0x000000ffu);      /* R */
        }
        dst += w;
    }
    return (uint8_t*)rgbabuf;
}

/* Pointer to the visible crop origin of the raw XRGB8888 buffer, for hosts
   that upload it straight into a WebGL texture. The row stride is
   geowasm_frame_pitch() bytes; the shader swizzles BGR -> RGB. */
KEEPALIVE uint8_t* geowasm_frame_xrgb(int x, int y) {
    return (uint8_t*)&vbuf[y * LSPC_WIDTH + x];
}

/* Row stride of the XRGB8888 frame buffer in bytes. */
KEEPALIVE int geowasm_frame_pitch(void) {
    return LSPC_WIDTH * (int)sizeof(uint32_t);
}

KEEPALIVE int16_t* geowasm_audio_ptr(void) {
    return abuf;
}

/* Set controller state for a player (active-high mask, see input_btn docs). */
KEEPALIVE void geowasm_input(int port, uint32_t mask) {
    if (port >= 0 && port < 4)
        input_btn[port] = mask;
}

/* Set system-button state: bit 0 coin1, 1 coin2, 2 service, 3 test. */
KEEPALIVE void geowasm_input_sys(uint32_t mask) {
    input_sys = mask;
}

/* Relative trackball movement for this frame (The Irritating Maze). */
KEEPALIVE void geowasm_input_axis(int dx, int dy) {
    axis_x = dx;
    axis_y = dy;
}

/* Select the input device mode (INPUT_MODE_*). Rewires callbacks. */
KEEPALIVE void geowasm_set_input_mode(int mode) {
    cfg_input_mode = mode;
    shim_params_input();
}

KEEPALIVE void geowasm_set_dips(int freeplay, int settingmode) {
    dip_freeplay = (uint32_t)freeplay;
    dip_settingmode = (uint32_t)settingmode;
}

KEEPALIVE void geowasm_set_memcard(int inserted, int wp) {
    memcard_inserted = (uint32_t)inserted;
    memcard_wp = (uint32_t)wp;
}

/* Raw palette (1) vs resistor network palette (0, default). */
KEEPALIVE void geowasm_set_palette(int raw) {
    geo_lspc_set_palette(raw);
}

/* ADPCM accumulator wrap hack (default on; off fixes e.g. Ganryu SFX). */
KEEPALIVE void geowasm_set_adpcm_wrap(int wrap) {
    geo_set_adpcm_wrap(wrap);
}

/* Overclock: disable the 68K clock divider. */
KEEPALIVE void geowasm_set_overclock(int oc) {
    geo_set_div68k(!oc);
}

/* Lowest log level that reaches the console, as a geo_loglevel (0 = DBG,
   1 = INF, 2 = WRN, 3 = ERR). Pass 5 to silence everything. */
KEEPALIVE void geowasm_set_loglevel(int level) {
    cfg_loglevel = level;
}

/* ------------------------------------------------------------ save states */

KEEPALIVE size_t geowasm_state_size(void) {
    return geo_state_size();
}

KEEPALIVE const void* geowasm_state_save(void) {
    return geo_state_save_raw();
}

KEEPALIVE int geowasm_state_load(const void *data) {
    int ok = geo_state_load_raw(data);
    /* The CDDA position comes from the state; drop audio resampled from
       the old position. */
    shim_cdda_reset();
    return ok;
}

/* -------------------------------------------------------------- save data */

/* Direct views into battery-backed regions for host-side persistence.
   type: enum geo_memtype (NVRAM=4, CARTRAM=5, MEMCARD=7, CDBRAM=9). */
KEEPALIVE const void* geowasm_mem_ptr(unsigned type, size_t *size_out) {
    return geo_mem_ptr(type, size_out);
}

/* Convenience wrappers that avoid passing an out-pointer from JS. */
static size_t memsize_scratch = 0;

KEEPALIVE const void* geowasm_savedata_ptr(unsigned type) {
    memsize_scratch = 0;
    return geo_mem_ptr(type, &memsize_scratch);
}

KEEPALIVE size_t geowasm_savedata_size(void) {
    return memsize_scratch;
}

/* Copy externally persisted bytes back into a battery-backed region. */
KEEPALIVE int geowasm_savedata_restore(unsigned type, const void *data,
    size_t size) {
    size_t regionsz = 0;
    void *region = (void*)geo_mem_ptr(type, &regionsz);
    if (!region || !regionsz || size != regionsz)
        return 0;
    memcpy(region, data, size);
    return 1;
}

KEEPALIVE unsigned geowasm_cartram_present(void) {
    return geo_cartram_present();
}

KEEPALIVE int geowasm_get_system(void) {
    return geo_get_system();
}
