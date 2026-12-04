import { test, expect } from "playwright-test-coverage";

const TOKEN = "q3Zk1pV8xYw2LmN0aBcDeF";

test("a share link shows the owner's favorites and top picks without signing in", async ({ page }) => {
  await page.route(`**/api/share/${TOKEN}`, (route) =>
    route.fulfill({
      json: {
        name: "Pat",
        favorites: [
          { name: "Iris", gender: "girl" },
          { name: "Oliver", gender: "boy" },
          { name: "Sage" },
        ],
        shortlist: ["Oliver"],
      },
    }),
  );

  await page.goto(`/shared/${TOKEN}`);

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Pat's favorite names");
  await expect(page.getByText("3 names Pat loves so far.")).toBeVisible();
  const picks = page.getByRole("region", { name: "Top picks" });
  await expect(picks.getByRole("listitem")).toHaveCount(1);
  await expect(picks).toContainText("Oliver");
  const all = page.getByRole("region", { name: "All favorites" });
  await expect(all.getByRole("listitem")).toHaveText(["♥ Iris", "♥ Oliver", "♥ Sage"]);
  await expect(page.getByRole("link", { name: /Get started/ })).toBeVisible();
});

test("a link that isn't shared anymore says so", async ({ page }) => {
  await page.route(`**/api/share/${TOKEN}`, (route) =>
    route.fulfill({ status: 404, json: { message: "This link isn't shared anymore." } }),
  );

  await page.goto(`/shared/${TOKEN}`);

  await expect(page.getByRole("heading", { name: "This list isn't shared anymore" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go to LittleRoots" })).toBeVisible();
});
