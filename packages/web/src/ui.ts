// The page's UI kit for extensions: DOM helpers, icons, the confirm dialog, the header notice line and the
// markdown renderer. Import it as "@get-ouroboros/ouroboros-web/ui".
//
//   import { confirmDialog, el, flash, icon, ui } from "@get-ouroboros/ouroboros-web/ui";

export { $, cap, copyButton, el, ensureShell, type IconName, type IconPath, icon, spinner, ui } from "./dom.ts";
export { confirmDialog } from "./confirm.ts";
export { flash } from "./flash.ts";
export { renderRich } from "./markdown.ts";
