import { createGetUrl } from "fumadocs-core/source";

export const appName = "Alchemy Game Cloud";
export const docsRoute = "/docs";
export const docsImageRoute = "/og/docs";
export const docsContentRoute = "/llms.mdx/docs";

/**
 * Optional GitHub source for "edit on GitHub" links, configured at build time
 * with NEXT_PUBLIC_DOCS_GITHUB_REPO="owner/repo" (and optionally
 * NEXT_PUBLIC_DOCS_GITHUB_BRANCH). When unset, GitHub links are hidden.
 */
function readGitConfig() {
  const repo = process.env.NEXT_PUBLIC_DOCS_GITHUB_REPO?.trim();
  const [user, name] = repo?.split("/") ?? [];
  if (!(user && name)) {
    return null;
  }
  return {
    branch: process.env.NEXT_PUBLIC_DOCS_GITHUB_BRANCH?.trim() || "main",
    contentDir: "apps/fumadocs/content/docs",
    repo: name,
    user,
  };
}

export const gitConfig = readGitConfig();

const getContentUrl = createGetUrl(docsContentRoute);

export function getPageMarkdownUrl(page: { slugs: string[]; locale?: string }) {
  const segments = [...page.slugs, "content.md"];

  return { segments, url: getContentUrl(segments, page.locale) };
}

const getImageUrl = createGetUrl(docsImageRoute);

export function getPageImageUrl(page: { slugs: string[]; locale?: string }) {
  const segments = [...page.slugs, "image.png"];

  return { segments, url: getImageUrl(segments, page.locale) };
}
