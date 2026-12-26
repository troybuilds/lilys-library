// Application entry point (loaded by index.html as an ES module).
//
// Wires the browser to the app: localStorage and the Web Locks API go to the
// store; the page goes to the renderer; clicks and form submits go to the
// controller. All logic lives in the modules it imports, each of which runs
// in Node tests with fakes.

import { createStore } from "./store.js";
import { getBrowserStorage, getLockManager, onLibraryStorageChange, triggerDownload } from "./browserStorage.js";
import { createDomView } from "./render.js";
import { createController } from "./controller.js";
import { bindEvents } from "./events.js";

/**
 * Starts the app in a window (the real one, or a test double).
 * @param {Window} win
 * @param {object} [overrides]  test seams passed to createStore / createController
 * @returns {{ controller, store, view, stop: () => void, ready: Promise<unknown> }}
 */
export function startApp(win, overrides = {}) {
    const access = getBrowserStorage(win);
    const store = createStore({
        storage: access.ok ? access.storage : null,
        locks: getLockManager(win),
        ...(overrides.store ?? {})
    });
    const view = createDomView(win.document);
    const controller = createController({
        store,
        view,
        ui: {
            confirm: (text) => win.confirm(text) === true,
            download: (file) => triggerDownload(win, file),
            reloadPage: () => win.location.reload(),
            wait: (ms) => new Promise((resolve) => win.setTimeout(resolve, ms))
        },
        ...(overrides.controller ?? {})
    });
    const unbind = bindEvents(view, controller);
    const unsubscribe = onLibraryStorageChange(win, () => controller.externalChange());
    const ready = controller.start();
    return {
        controller,
        store,
        view,
        ready,
        stop() {
            unbind();
            unsubscribe();
        }
    };
}

// In the browser, start immediately (module scripts run after the page is parsed).
if (typeof window !== "undefined" && window.document) {
    startApp(window);
}
