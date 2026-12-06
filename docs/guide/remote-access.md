# Remote access

`ouroboros --remote` lets you use the page from a phone. It runs `tailscale serve` in the foreground as a child process, proxying `https://<machine>.<tailnet>.ts.net:<port>` (the same port as the local server) to the server on `127.0.0.1`, and prints that Phone URL with the token, plus a QR code of it. Requirements: Tailscale on the Mac and on the phone, signed in to the same tailnet, with MagicDNS and HTTPS certificates enabled for the tailnet (in the admin console's DNS page). Both the URL's token and therefore the QR code change at every launch. The first load may take a few seconds while Tailscale issues the certificate.

- Anyone in your tailnet who has the URL can drive the agents, exactly as from the Mac.
- The Mac must stay awake; the wake lock only holds it awake while agents are working.
- The proxy stops when ouroboros quits. If ouroboros is killed with SIGKILL, the `tailscale serve` child may outlive it: check `tailscale serve status` and remove it with `tailscale serve --https=<port> off`. Ouroboros never runs `tailscale funnel` or `tailscale serve reset`.

