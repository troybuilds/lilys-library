// Connects page events to the controller. No app logic lives here.
//
// Buttons inside the banner, the messages and the book list are handled by
// one delegated listener per region: each button names its action in
// data-action and, for a book, the book's stable ID in data-id. Nothing is
// looked up by array position, and no inline (onclick) handlers are used.

const DELEGATED_REGIONS = Object.freeze(["statusBanner", "messages", "results"]);

/** The nearest element (from `target` up to `region`) that has a data-action. */
export function actionTarget(target, region) {
    for (let node = target; node && node !== region.parentNode; node = node.parentNode) {
        if (typeof node.getAttribute === "function" && node.getAttribute("data-action")) return node;
        if (node === region) break;
    }
    return null;
}

/**
 * @param {object} view  from render.js (createDomView)
 * @param {object} controller  from controller.js
 * @returns {() => void} removes every listener
 */
export function bindEvents(view, controller) {
    const els = view.elements;
    const removers = [];
    const listen = (target, type, handler) => {
        target.addEventListener(type, handler);
        removers.push(() => target.removeEventListener(type, handler));
    };

    listen(els.bookForm, "submit", (event) => {
        event.preventDefault();
        controller.submitForm(view.readForm());
    });

    listen(els.cancelButton, "click", (event) => {
        event.preventDefault();
        controller.cancelEdit();
    });

    listen(els.searchForm, "submit", (event) => {
        event.preventDefault();
        controller.search(view.readSearch());
    });

    for (const id of DELEGATED_REGIONS) {
        const region = els[id];
        listen(region, "click", (event) => {
            const button = actionTarget(event.target, region);
            if (!button || button.disabled) return;
            event.preventDefault();
            controller.handleAction(button.getAttribute("data-action"), { id: button.getAttribute("data-id") });
        });
    }

    return () => {
        for (const remove of removers.splice(0)) remove();
    };
}
