import Link from "next/link";

const sections = [
  {
    description:
      "Deploy your first Minecraft, TF2 or CS2 server in a few minutes.",
    href: "/docs/quickstart",
    title: "Quickstart",
  },
  {
    description:
      "Ports, startup variables, config files and tips for every game.",
    href: "/docs/games",
    title: "Games",
  },
  {
    description:
      "Console, file manager, editor, backups, variables and the AI assistant.",
    href: "/docs/panel",
    title: "Panel guide",
  },
  {
    description: "How scale-to-zero works and what you pay while asleep.",
    href: "/docs/hibernation",
    title: "Serverless hibernation",
  },
  {
    description:
      "Plans, prices, the Static IP add-on, regions and the free trial.",
    href: "/docs/billing",
    title: "Plans and billing",
  },
  {
    description:
      "Players can't connect, crash loops, stuck installs and CS2 GSLT errors.",
    href: "/docs/troubleshooting",
    title: "Troubleshooting",
  },
  {
    description: "REST and WebSocket endpoints for automation and bots.",
    href: "/docs/api",
    title: "API reference",
  },
  {
    description:
      "Run the whole platform on your own Hetzner account with Alchemy.",
    href: "/docs/self-hosting",
    title: "Self-hosting",
  },
];

export default function HomePage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-12 px-4 py-16">
      <section className="flex flex-col items-center gap-4 text-center">
        <span className="rounded-full border px-3 py-1 text-fd-muted-foreground text-xs">
          Minecraft · Bedrock · Team Fortress 2 · Counter-Strike 2
        </span>
        <h1 className="font-bold text-4xl tracking-tight sm:text-5xl">
          Game servers that sleep when nobody plays
        </h1>
        <p className="max-w-2xl text-fd-muted-foreground text-lg">
          Alchemy Game Cloud gives every server its own Hetzner Cloud VM, a full
          control panel and serverless hibernation, so the server only runs
          while people are online.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <Link
            className="rounded-lg bg-fd-primary px-4 py-2 font-medium text-fd-primary-foreground"
            href="/docs/quickstart"
          >
            Get started
          </Link>
          <Link
            className="rounded-lg border px-4 py-2 font-medium"
            href="/docs"
          >
            Read the docs
          </Link>
        </div>
      </section>
      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {sections.map((section) => (
          <Link
            className="rounded-xl border bg-fd-card p-5 transition-colors hover:bg-fd-accent"
            href={section.href}
            key={section.href}
          >
            <h2 className="mb-1 font-semibold">{section.title}</h2>
            <p className="text-fd-muted-foreground text-sm">
              {section.description}
            </p>
          </Link>
        ))}
      </section>
    </main>
  );
}
