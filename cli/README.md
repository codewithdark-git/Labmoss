# labmoss

Installs skills, agents and plugins into the [Labmoss](https://github.com/codewithdark-git/Labmoss) desktop app.

```
node cli/labmoss.mjs debug-training              from the Labmoss library
node cli/labmoss.mjs owner/repo                  from any GitHub repository
node cli/labmoss.mjs owner/repo/path/to/skill    one folder of it
node cli/labmoss.mjs ./my-skill                  a folder on this PC
node cli/labmoss.mjs list                        what is installed
node cli/labmoss.mjs remove debug-training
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
