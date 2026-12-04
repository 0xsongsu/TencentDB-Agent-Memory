import { describe, expect, it } from "vitest";
import { handleV3MetaRoute } from "./v3-meta-router.js";
import { MetadataService } from "../service/metadata-service.js";
import { SqliteMetadataStore } from "../store/sqlite-adapter.js";

async function call(
  embeddedOwnerUserId: string | undefined,
  service = { getAgentForCaller: async (agentId: string) => ({ agent_id: agentId }) } as unknown as MetadataService,
  route = "agent/get",
  body: Record<string, unknown> = { agent_id: "team-agent:a" },
) {
  const responses: Array<{ status: number; body: unknown }> = [];
  const req = { headers: { "x-tdai-service-id": "ghast-desktop" } } as never;
  await handleV3MetaRoute(
    req,
    {} as never,
    `/v3/meta/${route}`,
    "POST",
    async () => body as never,
    (_res, status, body) => void responses.push({ status, body }),
    { getMetadataService: () => service, logger: console, embeddedOwnerUserId, getSupportedAgents: () => [] },
  );
  return responses[0];
}

describe("handleV3MetaRoute embedded owner", () => {
  it("runs a request without x-tdai-user-key as the embedded owner", async () => {
    const response = await call("profile-1");
    expect(response.status).toBe(200);
    expect((response.body as { data: { agent_id: string } }).data.agent_id).toBe("team-agent:a");
  });

  it("still rejects a missing user key outside embedded mode", async () => {
    expect((await call(undefined)).status).toBe(401);
  });

  it("keeps embedded-owner reads while filtering private assets before pagination", async () => {
    const store = new SqliteMetadataStore(":memory:");
    store.init();
    try {
      for (const user_id of ["owner", "member", "outsider"]) {
        store.createUser({ user_id, username: user_id, auth_provider: "local", external_id: user_id });
      }
      store.createTeam({ team_id: "ghast", name: "Ghast", owner_user_id: "owner" });
      store.addTeamMember({ team_id: "ghast", user_id: "member", role: "member" });
      for (const visibility of ["private", "team"] as const) {
        store.createAsset({ asset_id: visibility, team_id: "ghast", asset_type: "chat_memory",
          name: visibility, owner_user_id: "owner", source_type: "manual", visibility });
      }
      const service = new MetadataService(store, "ghast-desktop");
      expect((await call("owner", service, "asset/get", { asset_id: "private" })).status).toBe(200);
      expect((await call("member", service, "asset/get", { asset_id: "private" })).status).toBe(404);
      expect((await call("member", service, "asset/get", { asset_id: "team" })).status).toBe(200);
      expect((await call("outsider", service, "asset/get", { asset_id: "team" })).status).toBe(404);
      const owner = await call("owner", service, "asset/list", { team_id: "ghast" });
      expect(owner.status).toBe(200);
      expect(owner.body).toMatchObject({ data: { total: 2 } });
      const member = await call("member", service, "asset/list", { team_id: "ghast", limit: 1 });
      expect(member.status).toBe(200);
      expect(member.body).toMatchObject({ data: { total: 1, items: [{ asset_id: "team" }] } });
      const outsider = await call("outsider", service, "asset/list", { team_id: "ghast" });
      expect(outsider.status).toBe(200);
      expect(outsider.body).toMatchObject({ data: { total: 0, items: [] } });
    } finally {
      store.close();
    }
  });
});
