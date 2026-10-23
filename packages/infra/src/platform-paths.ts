/**
 * Filesystem layout of the control VM's state Volume (v3 H12/H13).
 * Side-effect free: shared by the Platform stack, its supervisor and the
 * operator scripts in `scripts/`.
 *
 *   /mnt/platform/repo              git clone (object store only; never run from)
 *   /mnt/platform/releases/<sha>    one exported checkout per deployed commit
 *   /mnt/platform/current           symlink -> the release the API runs from
 *   /mnt/platform/shared/.alchemy   game-server Alchemy state (local store)
 *   /mnt/platform/shared/.alchemy-local   local-driver data
 *   /mnt/platform/shared/bundle-cache     agent/waker bundle cache (F4)
 *
 * Every release links `.alchemy` and `.alchemy-local` to the shared
 * directory, so state survives releases and is backed up from one place.
 */
export const PLATFORM_VOLUME_PATH = "/mnt/platform";
/** Git clone the releases are exported from. */
export const PLATFORM_REPO_DIR = `${PLATFORM_VOLUME_PATH}/repo`;
export const PLATFORM_RELEASES_DIR = `${PLATFORM_VOLUME_PATH}/releases`;
/** Symlink to the active release (the API's `ALCHEMY_REPO_ROOT` default). */
export const PLATFORM_CURRENT_DIR = `${PLATFORM_VOLUME_PATH}/current`;
export const PLATFORM_SHARED_DIR = `${PLATFORM_VOLUME_PATH}/shared`;
/** Bundle cache shared by every provisioner job (`ALCHEMY_BUNDLE_CACHE`). */
export const PLATFORM_BUNDLE_CACHE_DIR = `${PLATFORM_SHARED_DIR}/bundle-cache`;
/** Runtime directories that live in {@link PLATFORM_SHARED_DIR}, linked into every release. */
export const SHARED_RELEASE_ENTRIES = [".alchemy", ".alchemy-local"] as const;
/** Releases kept on disk (the active one included). */
export const KEEP_RELEASES = 3;
