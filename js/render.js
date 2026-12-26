// Turns the view model (view.js) into DOM, and reads the form.
//
// Safety: every user-provided value (titles, authors, ...) reaches the page
// only through textContent or as an attribute value set with setAttribute.
// Nothing is ever parsed as HTML: this module never uses innerHTML,
// outerHTML, insertAdjacentHTML or document.write, and it refuses to set
// event-handler (on...) or other script-capable attributes.
//
// Each region is rebuilt only when its content changed, so screen readers do
// not re-announce it and keyboard focus is kept where it was.

/** The form fields: model field name -> input element id (the v1 ids). */
export const FIELD_INPUTS = Object.freeze({
    title: "newTitleInput",
    author: "newAuthorInput",
    series: "newSeriesInput",
    genre: "newGenreInput",
    status: "newReadInput",
    rating: "newRatingInput",
    lastRead: "newLastReadInput"
});

/** Field name -> the id of the element that shows its error. */
export const FIELD_ERRORS = Object.freeze({
    title: "newTitleError",
    author: "newAuthorError",
    series: "newSeriesError",
    genre: "newGenreError",
    status: "newReadError",
    rating: "newRatingError",
    lastRead: "newLastReadError"
});

export const EMPTY_FORM = Object.freeze({
    title: "", author: "", series: "", genre: "", status: "unread", rating: "", lastRead: ""
});

const REQUIRED_IDS = Object.freeze([
    "statusBanner", "messages", "announcer", "results",
    "searchForm", "authorInput", "searchButton", "clearSearchButton", "resetSearchButton", "statusFilter", "resultCount", "searchNote",
    "exportButton", "importButton", "importFileInput", "importHint", "backupNote", "importPanel",
    "heartJar", "jarVisual", "jarHearts", "jarMore", "heartCount", "heartJarEmpty", "heartJarCaption", "heartAnnouncer",
    "bookForm", "formHeading", "bookFieldset", "addBookButton", "cancelButton", "formError",
    ...Object.values(FIELD_INPUTS), ...Object.values(FIELD_ERRORS)
]);

const ALLOWED_ATTRIBUTE = /^(?:type|class|role|id|hidden|disabled|aria-[a-z]+|data-[a-z-]+)$/;

/**
 * Creates an element. `attrs` values are set with setAttribute (strings) or
 * as boolean attributes (true = present). Children are elements or strings;
 * strings always become text nodes.
 */
export function el(doc, tag, attrs = {}, children = []) {
    const node = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
        if (!ALLOWED_ATTRIBUTE.test(name)) throw new Error(`render.js does not set the attribute "${name}"`);
        if (value === false || value === null || value === undefined) continue;
        node.setAttribute(name, value === true ? "" : String(value));
    }
    for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        node.appendChild(typeof child === "string" ? doc.createTextNode(child) : child);
    }
    return node;
}

/** Depth-first search for an element by its data-action and data-id attributes. */
function findActionElement(root, actionName, id) {
    const stack = [...(root.children ?? [])];
    while (stack.length > 0) {
        const node = stack.shift();
        if (node.getAttribute?.("data-action") === actionName && (node.getAttribute("data-id") ?? null) === id) return node;
        stack.unshift(...(node.children ?? []));
    }
    return null;
}

function contains(root, node) {
    for (let n = node; n; n = n.parentNode) if (n === root) return true;
    return false;
}

/**
 * Replaces a region's children, then puts keyboard focus back on the
 * equivalent button if it was inside the region.
 */
function replaceRegion(doc, region, children) {
    const active = doc.activeElement;
    let refocus = null;
    if (active && contains(region, active) && active.getAttribute?.("data-action")) {
        refocus = { action: active.getAttribute("data-action"), id: active.getAttribute("data-id") ?? null };
    }
    region.replaceChildren(...children);
    if (refocus) {
        const target = findActionElement(region, refocus.action, refocus.id);
        if (target && !target.disabled) target.focus();
    }
}

function actionButton(doc, { action, label, disabled }, extra = {}) {
    return el(doc, "button", { type: "button", class: "secondary-button", "data-action": action, disabled: disabled === true, ...extra }, [label]);
}

function bannerNodes(doc, banner) {
    const nodes = [el(doc, "h2", { class: "banner-title" }, [banner.title])];
    for (const text of banner.body) nodes.push(el(doc, "p", {}, [text]));
    if (banner.actions.length > 0) {
        nodes.push(el(doc, "div", { class: "banner-actions" }, banner.actions.map((a) => actionButton(doc, a))));
    }
    if (banner.flow) {
        nodes.push(el(doc, "div", { class: "banner-flow", role: "group", "aria-label": banner.flow.title }, [
            el(doc, "h3", {}, [banner.flow.title]),
            ...banner.flow.body.map((text) => el(doc, "p", {}, [text])),
            el(doc, "div", { class: "banner-actions" }, banner.flow.actions.map((a) => actionButton(doc, a)))
        ]));
    }
    return nodes;
}

function messageNode(doc, message) {
    const id = String(message.id);
    return el(doc, "div", { class: `message tone-${message.tone}`, "data-message-id": id }, [
        el(doc, "p", { class: "message-text" }, [message.text]),
        el(doc, "div", { class: "message-actions" }, [
            ...(message.actions ?? []).map((a) => actionButton(doc, a, { "data-id": id })),
            el(doc, "button", { type: "button", class: "dismiss-button", "data-action": "dismiss", "data-id": id, "aria-label": "Dismiss this message" }, ["×"])
        ])
    ]);
}

function detail(doc, label, value) {
    return el(doc, "p", {}, [el(doc, "strong", {}, [label]), ` ${value}`]);
}

/** One book card. Every value is text; the book is addressed by its stable ID. */
export function bookCardNode(doc, card) {
    return el(doc, "article", { class: card.pending ? "book-card pending" : "book-card", "data-book-id": card.id }, [
        el(doc, "h3", {}, [card.title]),
        card.pending ? el(doc, "p", { class: "pending-badge" }, ["Not saved yet"]) : null,
        detail(doc, "Author:", card.author),
        detail(doc, "Series:", card.series),
        detail(doc, "Genre:", card.genre),
        detail(doc, "Read Status:", card.status),
        detail(doc, "⭐ Rating:", card.rating),
        detail(doc, "📅 Last Read:", card.lastRead),
        el(doc, "div", { class: "card-actions" }, [
            el(doc, "button", {
                type: "button", class: "favorite-button", "data-action": "favorite", "data-id": card.id,
                "aria-pressed": card.favorite ? "true" : "false", "aria-label": card.favoriteLabel, disabled: card.disabled
            }, [card.favorite ? "❤️" : "🤍"]),
            el(doc, "button", { type: "button", "data-action": "edit", "data-id": card.id, "aria-label": card.editLabel, disabled: card.disabled }, ["✏️ Edit"]),
            el(doc, "button", { type: "button", "data-action": "delete", "data-id": card.id, "aria-label": card.deleteLabel, disabled: card.disabled }, ["🗑 Delete"])
        ])
    ]);
}

/**
 * Binds the renderer to the page.
 * @param {Document} doc
 */
export function createDomView(doc) {
    const byId = {};
    const missing = [];
    for (const id of REQUIRED_IDS) {
        byId[id] = doc.getElementById(id);
        if (!byId[id]) missing.push(id);
    }
    if (missing.length > 0) throw new Error(`The page is missing: ${missing.join(", ")}`);

    const last = { banner: undefined, messages: undefined, results: undefined, note: undefined, panel: undefined, jar: undefined };
    // The last Heart Jar celebration played (or skipped while hidden): each
    // celebration plays at most once, whatever renders follow.
    let celebratedToken = null;
    const changed = (region, value) => {
        const key = JSON.stringify(value);
        if (last[region] === key) return false;
        last[region] = key;
        return true;
    };

    function renderBanner(banner) {
        if (!changed("banner", banner)) return;
        const region = byId.statusBanner;
        if (!banner) {
            region.replaceChildren();
            region.hidden = true;
            region.setAttribute("class", "status-banner");
            return;
        }
        region.setAttribute("class", `status-banner tone-${banner.tone}`);
        region.hidden = false;
        replaceRegion(doc, region, bannerNodes(doc, banner));
    }

    function renderMessages(messages) {
        if (!changed("messages", messages)) return;
        replaceRegion(doc, byId.messages, messages.map((m) => messageNode(doc, m)));
    }

    function renderResults(results) {
        if (!changed("results", results)) return;
        const nodes = results.cards.map((card) => bookCardNode(doc, card));
        if (results.empty) nodes.push(el(doc, "p", { class: "empty-results" }, [results.empty]));
        if ((results.emptyActions ?? []).length > 0) {
            nodes.push(el(doc, "div", { class: "banner-actions" }, results.emptyActions.map((a) => actionButton(doc, a))));
        }
        replaceRegion(doc, byId.results, nodes);
    }

    const filterButtons = () => [...byId.statusFilter.children].filter((n) => n.getAttribute("data-filter"));

    function renderSearch(search) {
        if (!search) return;
        byId.clearSearchButton.hidden = !search.showClear;
        const pressed = new Map(search.filters.map((f) => [f.value, f.pressed]));
        for (const button of filterButtons()) {
            button.setAttribute("aria-pressed", pressed.get(button.getAttribute("data-filter")) ? "true" : "false");
        }
        if (byId.resultCount.textContent !== search.count) byId.resultCount.textContent = search.count;
        byId.resultCount.hidden = search.count === "";
        if (!changed("note", search.note)) return;
        const note = search.note;
        replaceRegion(doc, byId.searchNote, note
            ? [el(doc, "p", { class: "search-note-text" }, [note.text]), el(doc, "div", { class: "banner-actions" }, note.actions.map((a) => actionButton(doc, a)))]
            : []);
    }

    function renderBackup(backup) {
        if (!backup) return;
        byId.exportButton.disabled = backup.exportDisabled;
        byId.importButton.disabled = backup.importDisabled;
        byId.importHint.textContent = backup.hint ?? "";
        byId.importHint.hidden = !backup.hint;
        const note = backup.note;
        byId.backupNote.textContent = note ? note.text : "";
        byId.backupNote.setAttribute("class", note ? `backup-note tone-${note.tone}` : "backup-note");
        byId.backupNote.hidden = !note;
        if (!changed("panel", backup.panel)) return;
        const panel = backup.panel;
        byId.importPanel.hidden = !panel;
        byId.importPanel.setAttribute("class", panel ? `import-panel import-${panel.kind}` : "import-panel");
        if (!panel) {
            replaceRegion(doc, byId.importPanel, []);
            return;
        }
        const list = (items, cls) => (items.length > 0
            ? el(doc, "ul", { class: cls }, items.map((text) => el(doc, "li", {}, [text])))
            : null);
        replaceRegion(doc, byId.importPanel, [
            el(doc, "h3", { class: "import-title" }, [panel.title]),
            panel.notice ? el(doc, "p", { class: "import-notice" }, [panel.notice]) : null,
            panel.kind === "error" ? el(doc, "p", {}, [panel.lines[0]]) : list(panel.lines, "import-summary"),
            list(panel.problems ?? [], "import-problems"),
            list(panel.kept, "import-kept"),
            el(doc, "p", { class: "import-warning" }, [panel.warning]),
            el(doc, "div", { class: "banner-actions" }, panel.actions.map((a) => actionButton(doc, a)))
        ].filter(Boolean));
    }

    /**
     * The hearts in the jar (decorative: the count is in text beside it). The
     * newest `newHearts` drop in, and a glow overlay plays once; both are new
     * elements, so each celebration starts its animation afresh.
     */
    function heartNodes(drawn, newHearts) {
        const hearts = [];
        for (let i = 0; i < drawn; i += 1) {
            const fresh = i >= drawn - newHearts;
            const drop = fresh ? String(Math.min(i - (drawn - newHearts), 4)) : null;
            hearts.push(el(doc, "span", { class: fresh ? "jar-heart heart-new" : "jar-heart", "data-drop": drop }, ["❤️"]));
        }
        if (newHearts > 0) hearts.push(el(doc, "span", { class: "jar-celebrate" }));
        return hearts;
    }

    function renderHeartJar(jar) {
        if (!jar) return;
        byId.heartJar.hidden = !jar.visible;
        byId.heartCount.textContent = jar.countText;
        byId.heartJarCaption.textContent = jar.caption;
        byId.heartJarEmpty.textContent = jar.empty ?? "";
        byId.heartJarEmpty.hidden = !jar.empty;
        const celebration = jar.celebration;
        const fresh = celebration !== null && celebration.token !== celebratedToken;
        if (celebration) celebratedToken = celebration.token;
        const play = fresh && jar.visible;
        // Rebuilt only when the picture changes or a new celebration plays, so
        // an animation is never cut short or replayed by an unrelated render.
        const structural = changed("jar", { drawn: jar.drawn, more: jar.moreText });
        if (structural || play) {
            byId.jarHearts.replaceChildren(...heartNodes(jar.drawn, play ? Math.min(celebration.earned, jar.drawn) : 0));
            byId.jarMore.textContent = jar.moreText ?? "";
            byId.jarMore.hidden = !jar.moreText;
        }
        if (play && jar.announcement) {
            byId.heartAnnouncer.textContent = "";
            byId.heartAnnouncer.textContent = jar.announcement;
        }
    }

    function renderForm(form) {
        byId.formHeading.textContent = form.heading;
        byId.addBookButton.textContent = form.submitLabel;
        byId.cancelButton.hidden = !form.showCancel;
        byId.bookFieldset.disabled = form.disabled;
        byId.addBookButton.disabled = form.disabled;
        byId.cancelButton.disabled = false;
        if (form.maxDate) byId[FIELD_INPUTS.lastRead].setAttribute("max", form.maxDate);
        for (const [field, inputId] of Object.entries(FIELD_INPUTS)) {
            const message = form.errors[field] ?? "";
            const error = byId[FIELD_ERRORS[field]];
            error.textContent = message;
            error.hidden = message === "";
            const input = byId[inputId];
            if (message) input.setAttribute("aria-invalid", "true");
            else input.removeAttribute("aria-invalid");
        }
        const other = Object.entries(form.errors)
            .filter(([field]) => !Object.prototype.hasOwnProperty.call(FIELD_INPUTS, field))
            .map(([, message]) => message);
        byId.formError.textContent = other.join(" ");
        byId.formError.hidden = other.length === 0;
    }

    return {
        /** Updates every region from a view model. */
        render(vm) {
            renderBanner(vm.banner);
            renderMessages(vm.messages);
            renderForm(vm.form);
            renderResults(vm.results);
            renderSearch(vm.search);
            renderBackup(vm.backup);
            renderHeartJar(vm.heartJar);
            byId.searchButton.disabled = vm.searchDisabled;
        },

        /** The form's current values (raw strings, as typed). */
        readForm() {
            const values = {};
            for (const [field, inputId] of Object.entries(FIELD_INPUTS)) values[field] = byId[inputId].value;
            return values;
        },

        /** Puts values into the form (missing fields are emptied). */
        fillForm(values) {
            for (const [field, inputId] of Object.entries(FIELD_INPUTS)) {
                const value = values[field];
                byId[inputId].value = value === null || value === undefined ? EMPTY_FORM[field] : String(value);
            }
        },

        resetForm() {
            this.fillForm(EMPTY_FORM);
        },

        readSearch() {
            return byId.authorInput.value;
        },

        setSearch(text) {
            byId.authorInput.value = text;
        },

        focusSearch() {
            byId.authorInput.focus();
        },

        /** Opens the browser's file chooser for an import (a fresh choice each time). */
        openFilePicker() {
            byId.importFileInput.value = "";
            byId.importFileInput.click();
        },

        /** The file chosen for an import, or null; the chooser is then emptied for the next choice. */
        takeSelectedFile() {
            const file = byId.importFileInput.files?.[0] ?? null;
            byId.importFileInput.value = "";
            return file;
        },

        focusImportPanel() {
            if (!byId.importPanel.hidden) byId.importPanel.focus();
        },

        focusImportButton() {
            byId.importButton.focus();
        },

        /** Focuses the status filter button for `value` ("all", "read" or "unread"). */
        focusFilter(value) {
            const button = filterButtons().find((b) => b.getAttribute("data-filter") === value);
            if (button) button.focus();
        },

        focusField(field) {
            byId[FIELD_INPUTS[field] ?? FIELD_INPUTS.title].focus();
        },

        /** Says something to screen-reader users (a polite live region). */
        announce(text) {
            byId.announcer.textContent = "";
            byId.announcer.textContent = text;
        },

        elements: byId
    };
}
