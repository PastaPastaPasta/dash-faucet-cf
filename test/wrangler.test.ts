import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveConfig, type Env } from "../src/config";
import { FAUCET } from "./fixtures";

function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

const config = JSON.parse(stripJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")));

describe("wrangler.jsonc", () => {
  it("resolves the deployed testnet vars, so a bad limit fails here and not in production", () => {
    const cfg = resolveConfig({
      ...config.env.testnet.vars,
      FAUCET_WIF: FAUCET.testnet.wif,
      CAP_SECRET: "test",
      INVITATION_SECRET: "test",
      INVITATION_FAUCET_WIF: "XBHddvWWiMu3nZhhpTXBQWJMmdz5JNKJD85b9fgKAckCoSri4D8g",
    } as Env);
    const tdash = (n: number) => n * 100_000_000;
    expect(cfg.dailyBudgetSats).toBe(tdash(500));
    expect(cfg.codeDailyBudgetSats).toBe(tdash(250));
    expect(cfg.apiKeys.dailySats).toBe(tdash(100));
    expect(cfg.apiKeys.totalDailySats).toBe(tdash(200));
    expect(cfg.auth.uncappedDomain).toBe("dash.org");
    // Room for two masternode payouts when the alarm fires.
    expect(cfg.reserveWarnSats).toBe(tdash(2500));
    // What codes, keys and accounts can never take from the public.
    expect(cfg.dailyBudgetSats - cfg.codeDailyBudgetSats - cfg.apiKeys.totalDailySats).toBe(tdash(50));
    expect(cfg.amounts).toEqual({
      turnstileAboveSats: tdash(2),
      publicMaxSats: tdash(25),
      ipDailySats: tdash(25),
      largeDailySats: tdash(200),
    });
    expect(cfg.runwayWarnDays).toBe(7);
  });


  it("sends / to the Worker first on testnet, so /?network=mainnet can redirect", () => {
    expect(config.env.testnet.assets.run_worker_first).toEqual(
      expect.arrayContaining(["/", "/keys", "/keys.html", "/admin", "/admin.html"]),
    );
  });
});
