/**
 * Stops a touch's default behaviour on an element (attach with `{@attach stopTouchDefaults}`): on iOS
 * a press otherwise starts its own gestures (text selection, Look Up, the magnifier) while a finger
 * is held or drags, and the next tap anywhere may only end that (e.g. holding a key of a game's keypad, drawing a line). Pointer events still arrive; the click that would follow doesn't, so
 * use it only where presses are handled with pointer events.
 */
export function stopTouchDefaults(element: Element) {
	const stop = (e: Event) => e.cancelable && e.preventDefault();
	element.addEventListener('touchstart', stop, { passive: false });
	return () => element.removeEventListener('touchstart', stop);
}
