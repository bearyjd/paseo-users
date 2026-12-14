import { createRegistry } from "./index.js";
import { sameUser } from "./same-user.js";
import { sameUserSandbox } from "./same-user-sandbox.js";
import { unixAccount } from "./unix-account.js";

/** Add a future strategy (for example rootless Podman) here and nowhere else. */
export const defaultRegistry = createRegistry([sameUser, sameUserSandbox, unixAccount]);
export const DEFAULT_ISOLATION = "same-user";
/** Same Linux user, but the daemon runs as a root-installed system unit that hides the rest of your home. */
export const SANDBOX_ISOLATION = "same-user-sandbox";
