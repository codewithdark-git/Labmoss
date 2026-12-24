# labmoss

Installs skills, agents and plugins into the [Labmoss](https://github.com/codewithdark-git/Labmoss) desktop app.

```
npx labmoss debug-training              from the Labmoss library
npx labmoss owner/repo                  from any GitHub repository
npx labmoss owner/repo/path/to/skill    one folder of it
npx labmoss ./my-skill                  a folder on this PC
npx labmoss list                        what is installed
npx labmoss remove debug-training
```

| Option | |
|---|---|
| `--project` | Install skills into the project in this folder (`.labmoss/skills`) instead of for every project |
| `--all` | Take everything a repository offers, without choosing |
| `--yes` | Do not ask before writing |

It shows what it is about to install, where it comes from and what an agent may do, then asks. A skill is a
set of instructions the agent follows, so install only from people you trust. New items are there the next
time you open the `/` menu; Labmoss does not need a restart.

A **skill** is a folder with a `SKILL.md`. An **agent** is a Markdown file in an `agents` folder. A **plugin**
is a folder that holds several of them. The format is the one Claude Code uses, and its tool names are
translated.
