"use client";

/**
 * Deprecated no-op.
 *
 * This used to draw a custom animated "ball" cursor and was paired with
 * `cursor: none` on the page wrapper. Hiding the system pointer is an
 * accessibility failure (it ignores OS pointer size/colour settings that
 * low-vision users rely on, and the replacement ran an endless animation
 * loop). It now renders nothing so any stale import stays harmless.
 * Safe to delete once nothing imports it.
 */
export default function BallCursor() {
  return null;
}
