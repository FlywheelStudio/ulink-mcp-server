import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockServer } from "./_helpers.js";

vi.mock("../../client/ulink-api.js", () => ({
  apiRequest: vi.fn(),
}));

import { apiRequest } from "../../client/ulink-api.js";
import { registerApiKeyTools, scopeLabel } from "../api-keys.js";

const mockedApiRequest = vi.mocked(apiRequest);

describe("API Key tools", () => {
  let getHandler: ReturnType<typeof createMockServer>["getHandler"];

  beforeEach(() => {
    const mock = createMockServer();
    getHandler = mock.getHandler;
    registerApiKeyTools(mock.server);
  });

  // ---------------------------------------------------------------------------
  // list_api_keys
  // ---------------------------------------------------------------------------
  describe("list_api_keys", () => {
    it("calls GET /api-keys?projectId=:id with encoded projectId", async () => {
      const keys = [{ id: "k1", name: "Production" }];
      mockedApiRequest.mockResolvedValue(keys);

      const handler = getHandler("list_api_keys");
      const result = await handler({ projectId: "p1" });

      expect(mockedApiRequest).toHaveBeenCalledWith(
        "GET",
        `/api-keys?projectId=${encodeURIComponent("p1")}`,
      );
      expect(result.content[0].text).toBe(JSON.stringify(keys, null, 2));
    });

    it("adds a scope label and keeps lastUsedAt when the API sends them", async () => {
      mockedApiRequest.mockResolvedValue([
        { id: "k1", name: "Server", scopes: ["sdk", "links"], lastUsedAt: "2026-12-16T10:00:00.000Z" },
        { id: "k2", name: "App", scopes: ["sdk"], lastUsedAt: null },
      ]);

      const result = await getHandler("list_api_keys")({ projectId: "p1" });
      const keys = JSON.parse(result.content[0].text);

      expect(keys[0]).toMatchObject({ scope: "Full (SDK and links)", lastUsedAt: "2026-12-16T10:00:00.000Z" });
      expect(keys[1]).toMatchObject({ scope: "SDK only", lastUsedAt: null });
    });

    it("tolerates keys without scopes or lastUsedAt (older API)", async () => {
      const keys = [{ id: "k1", name: "Old", createdAt: "2026-01-01T00:00:00.000Z" }];
      mockedApiRequest.mockResolvedValue(keys);

      const result = await getHandler("list_api_keys")({ projectId: "p1" });

      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toEqual(keys);
    });

    it("returns error on failure", async () => {
      mockedApiRequest.mockRejectedValue(new Error("Unauthorized"));

      const handler = getHandler("list_api_keys");
      const result = await handler({ projectId: "p1" });

      expect(result.isError).toBe(true);
    });

    it("handles non-Error thrown values gracefully", async () => {
      mockedApiRequest.mockRejectedValue("string error");

      const handler = getHandler("list_api_keys");
      const result = await handler({ projectId: "p1" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("string error");
    });
  });

  // ---------------------------------------------------------------------------
  // create_api_key
  // ---------------------------------------------------------------------------
  describe("create_api_key", () => {
    it("calls POST /api-keys?projectId=:id with name", async () => {
      const newKey = { id: "k2", name: "Staging", key: "sk_..." };
      mockedApiRequest.mockResolvedValue(newKey);

      const handler = getHandler("create_api_key");
      const result = await handler({ projectId: "p1", name: "Staging" });

      expect(mockedApiRequest).toHaveBeenCalledWith(
        "POST",
        "/api-keys?projectId=p1",
        { name: "Staging" },
      );
      expect(result.content[0].text).toBe(JSON.stringify(newKey, null, 2));
    });

    it("does not send scopes when sdkOnly is false", async () => {
      mockedApiRequest.mockResolvedValue({ id: "k2", name: "Server", key: "ulk_x" });

      await getHandler("create_api_key")({ projectId: "p1", name: "Server", sdkOnly: false });

      expect(mockedApiRequest).toHaveBeenCalledWith("POST", "/api-keys?projectId=p1", { name: "Server" });
    });

    it("sends scopes [sdk] when sdkOnly is true and labels the result", async () => {
      mockedApiRequest.mockResolvedValue({ id: "k3", name: "App", key: "ulk_y", scopes: ["sdk"] });

      const result = await getHandler("create_api_key")({ projectId: "p1", name: "App", sdkOnly: true });

      expect(mockedApiRequest).toHaveBeenCalledWith("POST", "/api-keys?projectId=p1", {
        name: "App",
        scopes: ["sdk"],
      });
      expect(JSON.parse(result.content[0].text)).toMatchObject({ scope: "SDK only" });
      expect(result.content).toHaveLength(1);
    });

    it("warns when sdkOnly was requested but the response has no SDK-only scope", async () => {
      // An API build that strips unknown body fields would create a full key.
      mockedApiRequest.mockResolvedValue({ id: "k4", name: "App", key: "ulk_z" });

      const result = await getHandler("create_api_key")({ projectId: "p1", name: "App", sdkOnly: true });

      expect(result.content).toHaveLength(2);
      expect(result.content[1].text).toContain("did not confirm an SDK-only scope");
    });

    it("returns error on failure", async () => {
      mockedApiRequest.mockRejectedValue(new Error("Limit exceeded"));

      const handler = getHandler("create_api_key");
      const result = await handler({ projectId: "p1", name: "Test" });

      expect(result.isError).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // scopeLabel
  // ---------------------------------------------------------------------------
  describe("scopeLabel", () => {
    it("maps known scope sets regardless of order", () => {
      expect(scopeLabel(["links", "sdk"])).toBe("Full (SDK and links)");
      expect(scopeLabel(["sdk"])).toBe("SDK only");
      expect(scopeLabel(["links"])).toBe("Links only");
    });

    it("returns undefined for missing or empty scopes and passes unknown ones through", () => {
      expect(scopeLabel(undefined)).toBeUndefined();
      expect(scopeLabel([])).toBeUndefined();
      expect(scopeLabel(["future"])).toBe("future");
    });
  });

  // ---------------------------------------------------------------------------
  // revoke_api_key
  // ---------------------------------------------------------------------------
  describe("revoke_api_key", () => {
    it("calls DELETE /api-keys/:id", async () => {
      mockedApiRequest.mockResolvedValue(undefined);

      const handler = getHandler("revoke_api_key");
      const result = await handler({ apiKeyId: "k1" });

      expect(mockedApiRequest).toHaveBeenCalledWith("DELETE", "/api-keys/k1");
      expect(result.content[0].text).toContain(
        "Successfully revoked API key k1",
      );
    });

    it("returns error on failure", async () => {
      mockedApiRequest.mockRejectedValue(new Error("Not found"));

      const handler = getHandler("revoke_api_key");
      const result = await handler({ apiKeyId: "bad" });

      expect(result.isError).toBe(true);
    });
  });
});
