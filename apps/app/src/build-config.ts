/**
 * Build-time configuration module.
 * In the Git working tree this stays set to the local loopback development defaults.
 * During `scripts/package-app.sh` runs, an isolated temporary copy overrides these
 * constants so production bundles contain zero loopback or cleartext HTTP rules.
 */
export const BUILD_API_BASE_URL: string = "http://127.0.0.1:8787";
export const IS_PRODUCTION_BUILD: boolean = false;
export const DEV_LOOPBACK_AUDIO_HOSTS: readonly string[] = [
  "127.0.0.1",
  "localhost",
  "10.0.2.2",
];
