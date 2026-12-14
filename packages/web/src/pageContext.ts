// What the page knows about itself, handed to the client before any other module loads: the app's name (the server
// writes `appName` into <title>; read here, before the page puts a task title in front of it) and the connection's
// settings (host, token, the server's auth mode, the session the address bar names). Imported first by the page and by
// the extension entry points, so storage keys and `sessionId` are right for modules that read them when they load.

import { configureConnection, setAppName } from "@get-ouroboros/ouroboros-client";
import { serverAuthenticates } from "./auth.ts";
import { urlSession, urlToken } from "./navigation.ts";

setAppName(document.title);
configureConnection({ host: location.host, secure: location.protocol === "https:", token: urlToken(), serverAuth: serverAuthenticates(document), sessionId: urlSession() });
