import { touchFirst } from './pointer';

/**
 * No pinch zoom on iOS (with `keel/ui/adaptive.css`): iOS Safari ignores the viewport's
 * user-scalable=no and `touch-action` for pinching, and starts a pinch with this event. Only on
 * touch screens: Safari on a Mac sends it for a trackpad's pinch, which stays a zoom there. Call
 * once at start.
 */
export function preventPinchZoom(): void {
	if (touchFirst) document.addEventListener('gesturestart', (event) => event.preventDefault());
}
