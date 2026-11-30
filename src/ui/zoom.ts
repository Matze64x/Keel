/**
 * No pinch zoom on iOS (mobile-first apps, with `keel/ui/mobile-first.css`): iOS Safari ignores the
 * viewport's user-scalable=no and `touch-action` for pinching, and starts a pinch with this event.
 * Call once at start.
 */
export function preventPinchZoom(): void {
	document.addEventListener('gesturestart', (event) => event.preventDefault());
}
