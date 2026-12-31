## Labmoss 0.6.2

Labmoss now looks and works like what it is: an agent that does the research work for you and reports back. This release also makes runs on your PC survive closing the app, makes numbers and stops honest, and asks before it reads or changes anything outside your project.

![Home](screens/home-dark.jpg)

![A chat with its goal and results](screens/chat-dark.jpg)

### An agent at work

- **Meet Mo.** Mo is Labmoss's character and its new app icon: a small moss creature whose three stalks are your chart. They rise when a run improves, stand level when nothing changes, slope down with a falling number, and droop when a run fails. Mo walks and climbs through the app, works along with the agent and waves when you are needed. Pick Mo up and let go: a soft landing is fine, a fall from high up is not, and Mo will let you know. You can switch Mo off in Settings.
- **The home page is an inbox.** One list shows what needs your answer, what the agent is on and what it finished, with its result; filter it by Needs you or Errors. Your projects stand beside it with how far their goals are, and one line at the top gives the agent its next job.
- **Smaller, sharper, more room.** Every screen was redrawn on one scale: new letters (Geist, included in the app), smaller buttons and fields, denser lists, one title bar with the page's name and actions, and signs instead of captions where the sign says it all. It is made for laptop screens first; in a small window the side panel lies over the page instead of squeezing it.
- **Every chat is a job.** A line at the top shows what the agent is doing at this moment, how long it has worked, what it has done, and how far the goal is.
- **Each thing is said once.** What runs now is in the chat's top line, no longer in four places at the same time.
- **A new chat sidebar.** Every chat has its own mark in line with the pages above it. What needs you or is being worked on comes first and says why; quiet chats follow under Today and Earlier. Search sits on the list it searches. Ctrl+B or the button in the title bar hides the sidebar, and a dot tells you when a chat needs you.
- **Runs is one flat list.** A run opens as a page of its own; "Runs" in the title bar leads back.
- **The Work panel.** The agent's plan, its team of sub-agents, and a chart of every result against your goal, in one place. It opens by itself when the first job starts. Project setup moved to the end.
- **Working chats show their current step in the sidebar**, and questions that wait for you come first.
- **Dictate instead of typing, on your own PC.** Use the microphone button or Ctrl+Shift+D. Labmoss writes your speech down with [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR), sentence by sentence while you speak. Your voice is not uploaded. The first use downloads about 36 MB for your language, then it works without internet. It knows 73 languages, such as English, Urdu and Hindi. For others, such as Pashto, it can use your model provider if you allow it, or Windows voice typing. The text is never sent by itself unless you ask for that in Settings.
- **Queue a message for later.** Enter tells the agent now; Ctrl+Enter keeps the message until the current work is done.
- **After a run, the next step is one click**: continue it, fix the error, or compare it with the best one.
- **Command palette** (Ctrl+K): go to any page, project, chat or run, start a run, or answer the agent.

### Runs on this PC

- **Keep a run going when you close Labmoss.** Closing asks what to do with a live run. Kept runs go on in the background and are picked up again at the next start, also after a crash.
- **Stop saves first.** The training gets time to write its checkpoint (30 seconds, changeable in Settings). A second Stop ends it at once. Abandon and Delete ask first and say that they end the run without saving.
- **Continue starts from the last checkpoint** and shows both runs as one line in the charts.
- **A run that silently began again from step 0 is noticed**, marked in the charts, and the agent has to tell you. If the log does not say whether it was a restart or a new epoch, Labmoss says that too.
- **NaN values are reported with the step** where they appeared and where the run recovered.

### Permissions

- **Allow once, or always in this project.** An "always" rule covers only what the card shows. Project settings lists the rules, and you can remove them. The card says that the rule still holds after the files it runs have changed, and that a training run it allows on your PC can use your Hugging Face and Kaggle logins (you can turn that off in Settings).
- Commands that only look at your project run without a question. Git asks first, because a downloaded project can carry its own git settings; allow it once for good in a project you trust. Paths outside the project, files with secrets, and commands that start other commands always ask.
- A question you have not answered yet stays open. The agent waits instead of going on without you.

### Clearer results

- Readable step names, scores and units; settings such as the learning rate are no longer ranked as results.
- Undo and redo of the agent's edits, per file or all at once. Undo keeps what you changed yourself in between.
- Mathematics, pictures and diagrams show in file previews and in Literature, and a syntax error in an edited Python file shows right at the step.
- The window opens where you left it: size, page, project and chat.

### Also fixed

- The terminal could stay empty when it was opened. It now always shows its prompt.
- A chat started from Home could say "Working" for good when its turn ended with an error.
- A deleted chat no longer stays on Home.
- In a small window the side panel opens over the page and no longer squeezes it.

### Known limits

- Continuing a stopped Kaggle **GPU** run was tested only without a real GPU session.
- Dictation was tested with recorded and computer-made speech, not yet with a live microphone. Unusual names and technical words may be misheard, so read the text before you send it.
- A run from this PC cannot be continued on Kaggle yet.
