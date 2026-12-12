import { describe, expect, it, vi } from 'vitest';
import {
	driftTrigger,
	dpiMismatch,
	fitMismatch,
	fitWindowVerified,
	overlayDriftMismatch,
	recoverDpiVerified,
	type DpiRecoveryOps,
	type PhysicalBox
} from './windowFit';

const target: PhysicalBox = { x: 652, y: 2160, w: 2560, h: 720 };

it('treats a hidden overlay as drift even when its saved geometry still fits', () => {
	expect(overlayDriftMismatch(target, target, false, false)).toBe('hidden');
	expect(overlayDriftMismatch(target, target, true, true)).toBe('minimized');
	expect(overlayDriftMismatch(target, target, true, false)).toBeNull();
});

/** A fake window whose "OS" applies each set immediately, except where a test scripts drift. */
function fakeWindow(opts: { driftOnce?: Partial<PhysicalBox>; alwaysDrift?: PhysicalBox } = {}) {
	let box: PhysicalBox = { x: 0, y: 0, w: 800, h: 600 };
	let drifted = false;
	const setPosition = vi.fn(async (x: number, y: number) => {
		box = { ...box, x, y };
		// Mirror tao's WM_DPICHANGED handling: Windows' suggested rect can override the position we
		// just set — once (a real DPI hop settles) or forever (a window we can never fit).
		if (opts.alwaysDrift) box = { ...opts.alwaysDrift };
		else if (opts.driftOnce && !drifted) {
			drifted = true;
			box = { ...box, ...opts.driftOnce };
		}
	});
	const setSize = vi.fn(async (w: number, h: number) => {
		box = { ...box, w, h };
		if (opts.alwaysDrift) box = { ...opts.alwaysDrift };
	});
	const readBack = vi.fn(async () => ({ ...box }));
	return {
		setPosition,
		setSize,
		readBack,
		get box() {
			return box;
		}
	};
}

describe('fitMismatch', () => {
	it('is null when the window exactly matches its target', () => {
		expect(fitMismatch(target, { ...target })).toBeNull();
	});

	it('names the axes that differ', () => {
		expect(fitMismatch(target, { ...target, y: 2100 })).toBe('y 2100≠2160');
		expect(fitMismatch(target, { x: 0, y: 1080, w: 3840, h: 1080 })).toBe(
			'x 0≠652, y 1080≠2160, w 3840≠2560, h 1080≠720'
		);
	});
});

describe('fitWindowVerified', () => {
	it('sets position then size and reports a clean fit on the first attempt', async () => {
		const win = fakeWindow();
		const sleep = vi.fn(async () => undefined);
		const result = await fitWindowVerified(win, target, { sleep });
		expect(result).toEqual({ ok: true, attempts: 1, mismatch: null });
		expect(win.setPosition).toHaveBeenCalledWith(652, 2160);
		expect(win.setSize).toHaveBeenCalledWith(2560, 720);
		expect(win.box).toEqual(target);
		expect(sleep).not.toHaveBeenCalled();
	});

	it('re-applies the fit when the OS moved the window off target (DPI hop / auto-restore)', async () => {
		// First set lands at y=2100 (as Windows' suggested rect would); the retry must fix it.
		const win = fakeWindow({ driftOnce: { y: 2100 } });
		const sleep = vi.fn(async () => undefined);
		const result = await fitWindowVerified(win, target, { sleep, attempts: 3 });
		expect(result).toEqual({ ok: true, attempts: 2, mismatch: 'y 2100≠2160' });
		expect(win.box).toEqual(target);
		expect(win.setPosition).toHaveBeenCalledTimes(2);
		expect(sleep).toHaveBeenCalledTimes(1);
	});

	it('gives up after the attempt budget and reports the last mismatch', async () => {
		const stuck: PhysicalBox = { x: 0, y: 1080, w: 3840, h: 1080 };
		const win = fakeWindow({ alwaysDrift: stuck });
		const result = await fitWindowVerified(win, target, {
			sleep: async () => undefined,
			attempts: 3
		});
		expect(result.ok).toBe(false);
		expect(result.attempts).toBe(3);
		expect(result.mismatch).toBe('x 0≠652, y 1080≠2160, w 3840≠2560, h 1080≠720');
		expect(win.setPosition).toHaveBeenCalledTimes(3);
	});

	it('treats an unreadable position as a clean fit (best-effort, never throws)', async () => {
		const win = fakeWindow();
		win.readBack.mockRejectedValue(new Error('window gone'));
		const result = await fitWindowVerified(win, target, { sleep: async () => undefined });
		expect(result).toEqual({ ok: true, attempts: 1, mismatch: null });
	});
});

describe('driftTrigger', () => {
	it('fires on a new mismatch and remembers it', () => {
		expect(driftTrigger(null, 'y 2152≠2160')).toEqual({ fire: true, next: 'y 2152≠2160' });
	});

	it('does not re-fire while the same mismatch persists after a refit', () => {
		expect(driftTrigger('y 2152≠2160', 'y 2152≠2160')).toEqual({
			fire: false,
			next: 'y 2152≠2160'
		});
	});

	it('re-arms when the mismatch changes or clears', () => {
		expect(driftTrigger('y 2152≠2160', 'x 644≠652')).toEqual({ fire: true, next: 'x 644≠652' });
		expect(driftTrigger('y 2152≠2160', null)).toEqual({ fire: false, next: null });
		expect(driftTrigger(null, null)).toEqual({ fire: false, next: null });
	});
});

/** Fake DpiRecoveryOps over a scripted content scale: the value the webview actually renders at. */
function fakeDpi(opts: { scale: number | Error; nudgedScale?: number | Error }) {
	const readContentScale = vi.fn(async () => {
		// After the nudge the "OS" re-answers with the corrected scale (or the same stale one when
		// no correction was scripted); an Error script = the window vanished mid-recovery.
		if (readContentScale.mock.calls.length > 1 && opts.nudgedScale !== undefined) {
			if (opts.nudgedScale instanceof Error) throw opts.nudgedScale;
			return opts.nudgedScale;
		}
		if (opts.scale instanceof Error) throw opts.scale;
		return opts.scale;
	});
	const nudgeSize = vi.fn(async () => undefined);
	const respawn = vi.fn(async () => undefined);
	return { readContentScale, nudgeSize, respawn };
}

describe('dpiMismatch', () => {
	it('is null when the content scale equals the monitor scale', () => {
		expect(dpiMismatch(1, 1)).toBeNull();
		expect(dpiMismatch(1.25, 1.25)).toBeNull();
		expect(dpiMismatch(1.5, 1.5)).toBeNull();
	});

	it('tolerates rounding jitter around the same scale', () => {
		expect(dpiMismatch(1, 1.01)).toBeNull();
		expect(dpiMismatch(1.25, 1.2401)).toBeNull();
	});

	it('names the content vs monitor scales when the webview renders at the wrong DPI', () => {
		expect(dpiMismatch(1, 1.25)).toBe('dpi 1.25≠1');
		expect(dpiMismatch(1.5, 1)).toBe('dpi 1≠1.5');
		expect(dpiMismatch(2, 2.5)).toBe('dpi 2.5≠2');
	});
});

describe('recoverDpiVerified', () => {
	const settle = { sleep: async () => undefined };

	it('does nothing when the content renders at the monitor scale', async () => {
		const ops = fakeDpi({ scale: 1 });
		const result = await recoverDpiVerified(ops, 1, settle);
		expect(result).toEqual({ ok: true, action: 'none', mismatch: null });
		expect(ops.nudgeSize).not.toHaveBeenCalled();
		expect(ops.respawn).not.toHaveBeenCalled();
	});

	it('treats an unreadable scale as clean (best-effort, never throws)', async () => {
		const ops = fakeDpi({ scale: new Error('webview gone') });
		const result = await recoverDpiVerified(ops, 1, settle);
		expect(result).toEqual({ ok: true, action: 'none', mismatch: null });
	});

	it('nudges the window size when the content DPI is stuck and the nudge fixes it', async () => {
		const ops = fakeDpi({ scale: 1.25, nudgedScale: 1 });
		const sleep = vi.fn(async () => undefined);
		const result = await recoverDpiVerified(ops, 1, { sleep });
		expect(result).toEqual({ ok: true, action: 'nudge', mismatch: 'dpi 1.25≠1' });
		expect(ops.nudgeSize).toHaveBeenCalledTimes(1);
		expect(sleep).toHaveBeenCalled();
		expect(ops.respawn).not.toHaveBeenCalled();
	});

	it('escalates to a respawn when the nudge leaves the content DPI stuck', async () => {
		const ops = fakeDpi({ scale: 1.25 });
		const result = await recoverDpiVerified(ops, 1, settle);
		expect(result).toEqual({ ok: true, action: 'respawn', mismatch: 'dpi 1.25≠1' });
		expect(ops.nudgeSize).toHaveBeenCalledTimes(1);
		expect(ops.respawn).toHaveBeenCalledTimes(1);
	});

	it('treats a window that vanished mid-recovery as recovered (nothing left to fix)', async () => {
		const ops = fakeDpi({ scale: 1.25, nudgedScale: new Error('window destroyed elsewhere') });
		const result = await recoverDpiVerified(ops, 1, settle);
		expect(result).toEqual({ ok: true, action: 'nudge', mismatch: 'dpi 1.25≠1' });
		expect(ops.respawn).not.toHaveBeenCalled();
	});

	it('reports a refused respawn instead of claiming success (rate-limited by the backend)', async () => {
		const ops = fakeDpi({ scale: 1.25 });
		ops.respawn.mockRejectedValue(new Error('rate limited'));
		const result = await recoverDpiVerified(ops, 1, settle);
		expect(result).toEqual({ ok: false, action: 'respawn', mismatch: 'dpi 1.25≠1' });
	});
});

describe('dpi ops type', () => {
	it('matches the DpiRecoveryOps shape used by the overlay adapter', () => {
		const ops: DpiRecoveryOps = {
			readContentScale: async () => 1,
			nudgeSize: async () => undefined,
			respawn: async () => undefined
		};
		expect(Object.keys(ops).sort()).toEqual(['nudgeSize', 'readContentScale', 'respawn']);
	});
});
