# Build the Android PWA package

The project includes a web export, a standalone PWA manifest, and a service
worker. It does not contain a signed APK: an Android package needs a hosted
HTTPS origin and a signing identity, which PWABuilder creates during its
Android packaging flow.

## Prepare the web app

1. Build the web version with `pnpm --filter @workspace/mobile run build:web`.
2. Host the generated static web output at the site root over HTTPS. Keep
   `manifest.json`, `service-worker.js`, `offline.html`, and the files in
   `icons/` at the root paths referenced by the manifest. The output is
   `artifacts/mobile/dist/`; the existing `build` command is for native Expo
   bundles, not the PWA.
3. Open the hosted site on a phone and confirm the app loads. In the app's
   connection settings, enter the HTTPS URL of the FastAPI service. If the
   service requires a key, enter that key there as well.
4. Configure the backend's `ALLOWED_ORIGINS` to include the exact HTTPS origin
   of the hosted PWA. Keep `SLICER_API_KEY` enabled for a public backend.

## Package with PWABuilder

1. Enter the hosted HTTPS site URL in PWABuilder.
2. Confirm that it detects `manifest.json`, the 192px and 512px icons, and the
   service worker; then choose the Android Trusted Web Activity package flow.
3. Use a unique Android application ID and complete the signing options in
   PWABuilder. Keep signing keys private and out of this project.
4. Host the `assetlinks.json` file produced for the signed package at
   `/.well-known/assetlinks.json` on the same HTTPS origin. This verifies the
   app/site association required for a full-screen Trusted Web Activity.
5. Reopen the hosted site and generated package to verify the association and
   download flow.

The native Expo app and the PWABuilder Android package are separate outputs.
The native app can be previewed with Expo; PWABuilder packages the hosted web
version.
