import { eveChannel } from "eve/channels/eve";
import { localDev, vercelOidc } from "eve/channels/auth";
import { betterAuthEveAuth, passwordEveAuth } from "../../apps/web/lib/eve-auth";

export default eveChannel({
  auth: [betterAuthEveAuth, passwordEveAuth, vercelOidc(), localDev()],
  // Camera frames and chosen pictures reach the agent as JPEG images under 4 MB.
  uploadPolicy: { allowedMediaTypes: ["image/jpeg"], maxBytes: 4 * 1024 * 1024 },
});
