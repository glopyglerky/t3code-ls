import { EnvironmentId, ServerIrohEndpoint } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { AppState, Platform } from "react-native";

import { pairEnvironment } from "../state/use-remote-environment-registry";

interface NativeEnrollment {
  exportEndpointId(): Promise<void>;
  pendingEnrollments(): Promise<Record<string, string>>;
  recordEnrollment(id: string, completed: boolean): Promise<void>;
}

const details = Schema.Struct({
  environmentId: EnvironmentId,
  code: Schema.String,
  peer: ServerIrohEndpoint,
});
const decode = Schema.decodeUnknownSync(details);

export function startPrivateIrohEnrollment() {
  if (Platform.OS !== "ios") return;
  const native = requireOptionalNativeModule<NativeEnrollment>("T3Iroh");
  if (native === null) return;
  let importing = false;
  const importAvailable = async () => {
    if (importing) return;
    importing = true;
    try {
      await native.exportEndpointId();
      for (const [id, value] of Object.entries(await native.pendingEnrollments())) {
        try {
          const entry = decode(JSON.parse(value));
          const url = "http://127.0.0.1:1/pair#token=" + encodeURIComponent(entry.code);
          const result = await pairEnvironment(url, entry.environmentId, entry.peer);
          await native.recordEnrollment(id, result.ok);
        } catch {
          await native.recordEnrollment(id, false);
        }
      }
    } finally {
      importing = false;
    }
  };
  const refresh = () => void importAvailable().catch(() => undefined);
  refresh();
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  return () => subscription.remove();
}
