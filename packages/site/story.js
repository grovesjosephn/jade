// Workspaces keep their identity when other changes land. Slots on the
// left and right of the mark are assigned separately from their colors.
export const jobs = {
  main: { light: '#006b51', dark: '#5ce7bf', color: '#00ad82', pigment: 0 },
  unlock: { light: '#ae371c', dark: '#ff9878', color: '#f56b43', pigment: 1 },
  nearby: { light: '#6542be', dark: '#c1a3ff', color: '#9470ff', pigment: 2 },
  map: { light: '#875400', dark: '#ffca64', color: '#efa324', pigment: 3 },
  receipts: { light: '#006298', dark: '#75cfff', color: '#209ddd', pigment: 4 },
}

// The first entry is the hero; the examples follow it.
export const story = [
  {
    hero: true,
    chapter: 'Git workspaces',
    title: 'Work across\nrepos.',
    text: 'Jade gives each task its own folder, with every Git repository it needs on the same branch. Start the next task while the last one is still in progress. Your existing checkouts stay as they are.',
  },
  {
    chapter: 'Your repos',
    title: 'Riders can’t\nunlock bikes.',
    text: 'Let’s walk through an example. You’re redesigning a bike-share app’s ride screen in `web` when riders report that bikes won’t unlock. Leave your edits where they are.',
    command: 'ls ~/code',
    result: 'api/   stations/   web/   worker/',
  },
  {
    add: 'unlock',
    chapter: 'Two repos',
    title: 'One fix.\nTwo repos.',
    text: 'From `~/code`, create the `unlock` workspace. Jade puts `web` and `api` side by side in one folder, each on a new branch named `unlock`.',
    command: 'jade new unlock --apps web,api',
    result: 'unlock/  →  web  +  api',
  },
  {
    add: 'nearby',
    chapter: 'One repo',
    title: 'Start small\nduring review.',
    text: 'While reviewers look at the `unlock` fix, try a better way to rank nearby docks. Create a `nearby` workspace with just the `api` repo.',
    command: 'jade new nearby --apps api',
    result: 'nearby/  →  api',
  },
  {
    expand: 'nearby',
    chapter: 'Three repos',
    title: 'Add two more\nrepos.',
    text: 'The new ranking works. Run `jade new` again with the same name to add `stations` and `web` to `nearby`. One crystal still represents all three repos.',
    command: 'jade new nearby --apps stations,web',
    result: 'nearby/  →  api  +  stations  +  web',
  },
  {
    add: 'map',
    chapter: 'An agent task',
    title: 'Give an agent\nits own space.',
    text: 'Create a `map` workspace for `web`. Open it in your coding agent to fix the blank map screen while you keep working in `nearby`.',
    command: 'jade new map --apps web',
    result: 'map/  →  web',
  },
  {
    add: 'receipts',
    chapter: 'Parallel work',
    title: 'Stop duplicate\nreceipts.',
    text: 'Customers get duplicate emails. In `receipts`, fix how `api` queues each email and how `worker` sends it. Your other workspaces stay untouched.',
    command: 'jade new receipts --apps api,worker',
    result: 'receipts/  →  api  +  worker',
  },
  {
    land: 'unlock',
    chapter: 'Unlock merged',
    title: 'Ship the fix.\nClear its space.',
    text: 'Both pull requests for `unlock` have merged. From `~/code`, remove the clean workspace. The `-d` flag also deletes branches Git confirms are merged.',
    command: 'jade workspace remove unlock -d',
    result: '3 workspaces left',
  },
  {
    land: 'receipts',
    chapter: 'Receipts merged',
    title: 'Clean up both\nrepos at once.',
    text: 'The fixes in `api` and `worker` have merged. Remove `receipts` to clean up both worktrees. The `api` files in `nearby` stay put.',
    command: 'jade workspace remove receipts -d',
    result: '2 workspaces left',
  },
  {
    land: 'map',
    chapter: 'Map merged',
    title: 'Wrap up the\nagent’s work.',
    text: 'You’ve merged the agent’s edit in `web`. Remove the `map` workspace. Your original redesign and the work in `nearby` are still there.',
    command: 'jade workspace remove map -d',
    result: '1 workspace left',
  },
  {
    land: 'nearby',
    chapter: 'Nearby merged',
    title: 'Back to your\nredesign.',
    text: 'The changes in `api`, `stations` and `web` have merged. Remove `nearby` and return to your original `web` folder. Your local edits are waiting for you.',
    command: 'jade workspace remove nearby -d',
    result: '0 workspaces left',
  },
]

let active = ['main']
for (const step of story) {
  if (step.add) active = [...active, step.add]
  if (step.land) active = active.filter((name) => name !== step.land)
  step.active = active
}
