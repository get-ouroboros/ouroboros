// The public extension entry, "@get-ouroboros/ouroboros-web/extend": the extension points of extend.ts plus the panes.
// It is separate from extend.ts so that the page's own modules (the sidebar, feedback) can use the registry without
// importing panes.ts, which imports them back. It hands the page's context to the client first, because the panes'
// modules read storage keys and the session when they load.

import "./pageContext.ts";

export * from "./extend.ts";
/** The role panes (a record by role), the pane type, the primary role's pane (undefined before the first state) and focusing its composer. */
export { focusPrimaryPane, type Pane, panes, primaryPane } from "./panes.ts";
