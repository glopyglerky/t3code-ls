import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

// Use the normal development signer without discovering or embedding another app's profile.
export default async function sign(options: SignOptions): Promise<void> {
  await signApplication({
    ...options,
    batchCodesignCalls: true,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
  });
}
