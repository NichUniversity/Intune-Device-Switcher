# The Intune Switcher 3000

*Moves devices to their cost center manager in seconds. Batteries not included.*

A small local web app for Microsoft Intune that reassigns a user's devices to their cost
center manager as the new **primary user** — no clicking through the Intune admin center
one device at a time.

![Screenshot](docs/screenshot.png)

## How it works

1. Enter the email of the device's **current primary user**.
2. Pick a **cost center** — the app shows which manager will become the new primary user.
3. **Find devices** lists that user's Intune devices whose names match the cost center
   (e.g. `PC-1001-…` for cost center 1001).
4. **Preview** shows exactly what will change; **Transfer devices** makes the change.

### Safety checks

- Transfer only unlocks after a Preview of the exact same selection.
- Each device is re-read from Intune right before the change and skipped if its primary
  user isn't the person you entered, or its name doesn't match the cost center.
- Only cost centers on your own list can be used.
- Devices it just moved are hidden for a couple of hours, since Intune's search can take a
  few minutes to show the new primary user.
- Every change, success or failure, is written to `data/audit.log` and shown on the page.

## Quick start

Requires [Node.js](https://nodejs.org) 18 or newer.

```bash
npm install
npm run demo     # try it with fake devices, no Microsoft calls
```

For live mode, make your own cost center list first (see [Configuration](#configuration)):

```bash
cp data/mappings.example.json data/mappings.json   # then edit it
npm start                                          # makes real changes in Intune
```

Then open <http://localhost:3000>. On Windows you can also double-click
**Start Intune Switcher 3000.bat**, which starts live mode.

In demo mode, use `demo.user@contoso.com` and cost center `1001`.

## Signing in (no app registration needed)

In live mode, click **Sign in with Microsoft** and use your work account. If browser
sign-in is blocked by policy, use **Sign in with a code instead** (device code flow).

The app signs in through Microsoft's own *Microsoft Graph Command Line Tools* public client
(the same one `Connect-MgGraph` uses), so you don't need to register an app in Entra ID.
Changes are made with **your** permissions and show under your name in Intune's audit log.

You'll need:

- An Intune role that can change a device's primary user (e.g. Intune Administrator, or a
  custom role with *Managed devices → Set primary user* and *Read*).
- Consent for the delegated Graph permissions `DeviceManagementManagedDevices.ReadWrite.All`
  and `User.ReadBasic.All`. If you see "Need admin approval", an admin must consent once.

## Configuration

### Cost centers → managers

Copy `data/mappings.example.json` to `data/mappings.json` and edit it (changes apply on page
refresh). Git ignores `data/mappings.json`, so your real names and emails stay out of the repo.
Demo mode always uses the example file.

```json
{
  "1001": { "manager": "Jane Rivera", "email": "jane.rivera@contoso.com" },
  "2002": { "manager": "Sam Patel",   "email": "sam.patel@contoso.com" }
}
```

`email` must be the manager's sign-in name (UPN) in Entra ID.

### Settings

Copy `.env.example` to `.env`:

| Setting | Default | What it does |
|---|---|---|
| `DEVICE_NAME_PREFIX` | `PC-{cc}-` | Device-name prefix that ties a device to a cost center. `{cc}` is replaced with the cost center. Leave blank to list all of the user's devices. |
| `TENANT_ID` | *(blank)* | Pin sign-in to one tenant. Blank allows any work account. |
| `PORT` | `3000` | Port to run on. |
| `CLIENT_ID` | Graph CLI Tools | Use your own public client app registration instead. |
| `ALLOW_NETWORK` | `false` | The app only answers requests from the same computer. Everyone using it acts as whoever is signed in, so think twice before enabling this. |

## Microsoft Graph calls

- `GET /v1.0/deviceManagement/managedDevices?$filter=userPrincipalName eq '<email>'`
- `GET /v1.0/deviceManagement/managedDevices/{id}`
- `GET /v1.0/users/{manager UPN}`
- `POST /beta/deviceManagement/managedDevices('{id}')/users/$ref` — setting the primary
  user is only available on the Graph **beta** endpoint, so it may change.

## Notes

- Sign-in is kept in memory only; restarting the app signs you out.
- Run it on your own computer. It holds one sign-in at a time, so it isn't built to be hosted
  for several people.
- Device enrollment manager accounts may be refused by Intune's search-by-user.
- Changing the primary user doesn't change who a device was *enrolled by*.
- Built with Node.js and Express, plain HTML/CSS/JS front end, no build step.

## License

Copyright (c) 2026 Nich Harsanyi. All rights reserved. This code is public for viewing only;
contact me for permission to use it. See [LICENSE](LICENSE).

---

Built by Nich Harsanyi. Not affiliated with or endorsed by Microsoft.
