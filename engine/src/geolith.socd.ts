/**
 * Opposite-direction filter for joystick masks.
 *
 * A real arcade stick cannot close Left and Right (or Up and Down) at once,
 * but a keyboard, a D-pad on the touch controls and a gamepad together can,
 * and games may react badly. Both directions of a pair are dropped (neutral).
 *
 * The SDK applies it to the combined mask of all input sources, never to one
 * source, so releasing one of the two directions brings the other one back.
 *
 * Import-free, so `npm test` can load it directly.
 */

const UP_DOWN = 0x1 | 0x2;
const LEFT_RIGHT = 0x4 | 0x8;

/**
 * Whether bits 0-3 of an input device's mask are directions. They are on the
 * joystick (`js`) and V-Liner panels; on the mahjong panel and The Irritating
 * Maze's trackball (`irrmaze`) they are other buttons.
 */
export function hasDirections(device: string): boolean {
  return device === 'js' || device === 'vliner';
}

export function neutralizeOpposites(mask: number): number {
  let result = mask >>> 0;
  if ((result & UP_DOWN) === UP_DOWN) result &= ~UP_DOWN;
  if ((result & LEFT_RIGHT) === LEFT_RIGHT) result &= ~LEFT_RIGHT;
  return result >>> 0;
}
