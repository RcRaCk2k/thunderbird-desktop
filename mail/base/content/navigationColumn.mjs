/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Publishes the size of the navigation column (the folder pane or the calendar
 * side bar) and of the bars above and below it, so that designs can let the
 * column take the full height of the window. See designs/layout.css.
 */

const root = document.documentElement;

/**
 * The pending animation frame request, if any.
 *
 * @type {?number}
 */
let measureFrame = null;

const observer = new ResizeObserver(() => {
  // Measure in the next frame, because the new values can resize the observed
  // elements again, which would cause a ResizeObserver loop.
  measureFrame ??= requestAnimationFrame(() => {
    measureFrame = null;
    measure();
  });
});

/**
 * The navigation column of the current tab.
 *
 * @type {?Element}
 */
let column = null;

/**
 * The about:3pane window of the current tab.
 *
 * @type {?Window}
 */
let about3Pane = null;

/**
 * Update the attribute and the CSS variables from the current sizes.
 */
function measure() {
  const height = id =>
    document.getElementById(id).getBoundingClientRect().height;
  const width = column?.getBoundingClientRect().width ?? 0;
  const inset = height("navigation-toolbox");
  const insetEnd = height("status-bar");
  const body = document.getElementById("messengerBody").getBoundingClientRect();
  const isRTL = document.dir == "rtl";
  const offset = isRTL ? window.innerWidth - body.right : body.left;

  root.toggleAttribute("navigation-column", width > 0);
  root.style.setProperty("--navigation-column-size", `${width}px`);
  root.style.setProperty("--navigation-column-end", `${offset + width}px`);
  root.style.setProperty("--navigation-inset", `${inset}px`);
  root.style.setProperty("--navigation-inset-end", `${insetEnd}px`);

  // The document has no root element while the tab is loading.
  const style = about3Pane?.document.documentElement?.style;
  style?.setProperty("--navigation-inset", `${width ? inset : 0}px`);
  style?.setProperty("--navigation-inset-end", `${width ? insetEnd : 0}px`);
}

/**
 * Find the navigation column of the current tab and follow its size.
 */
function update() {
  const tabmail = document.getElementById("tabmail");
  about3Pane = tabmail.currentAbout3Pane ?? null;

  let newColumn = null;
  if (["calendar", "tasks"].includes(tabmail.currentTabInfo?.mode.name)) {
    newColumn = document.getElementById("calSidebar");
  } else if (about3Pane) {
    newColumn = about3Pane.document.getElementById("folderPane");
  }

  if (newColumn != column) {
    if (column) {
      observer.unobserve(column);
    }
    column = newColumn;
    if (column) {
      observer.observe(column);
    }
  }
  measure();
}

window.addEventListener(
  "load",
  () => {
    for (const id of ["navigation-toolbox", "messengerBody", "status-bar"]) {
      observer.observe(document.getElementById(id));
    }
    document.getElementById("tabmail").registerTabMonitor({
      monitorName: "navigationColumn",
      onTabTitleChanged: update,
      onTabSwitched: update,
      onTabOpened() {},
      onTabClosing() {},
      onTabPersist() {},
      onTabRestored() {},
    });
    update();
  },
  { once: true }
);
// The folder pane doesn't exist before the document of the tab has loaded.
window.addEventListener("aboutMessageLoaded", update, true);
