# WIYREN SDK

Adaptive approval engine for onchain agents. Open-source SDK with a personalized model for each user.

WIYREN learns from the swaps and transfers each user approves or declines, then determines when the agent can act and when it requires confirmation.

> **Experimental.** The code has not been audited and must not be used to control real funds. WIYREN determines only when to ask. It does not detect scams or protect funds.

## Start

Needs Node 18 or newer. There are no dependencies, and the core makes no network requests. Only `wiyren/saved`, which is optional, contacts storage.wiyren.com. It is not on npm.

```sh
git clone https://github.com/wiyren/sdk.git
cd sdk
npm test
npm run example
```

To use it in a project, install it from the folder: `npm install ../sdk`.

```js
import { createWiyren } from 'wiyren';

const wiyren = createWiyren();
const run = wiyren.wrap(agent.run, {
  user: 'user-123',
  limits: {
    maxUsd: 500, // one action at or above this always asks
    maxAutoUsdPerDay: 1000, // the most that can run without asking per day
  },
  ask: action => showApproveButton(action), // must return true or false
});

await run({ type: 'send', to: '0x…', amountUsd: 40, feeUsd: 0.01 });
```

If the owner declines, `run` throws `Declined`, or returns the result of `onDecline`.

## What you pass

| Field | Needed | Notes |
|---|---|---|
| `type` | Yes | For example `send`, `swap` or `approve`. Without it, the action always asks. The model can tell 6 approved types apart per user, and any type after that always asks |
| `amountUsd` | Yes | Not needed when `unlimited` is true |
| `to`, `app`, `token` | When there is one | WIYREN works out what is new from what this owner approved before |
| `tokenAgeDays`, `feeUsd`, `slippagePct` | When known | A missing fee or slippage counts as 0, so pass them when you can |

Both limits are required. `maxAutoUsdPerDay: 0` means every action with an amount asks.

Use `describe` if your function takes different arguments. The time comes from the clock. Set `timeZone` to the owner's zone.

## When it always asks

These rules are fixed. The model cannot change them.

- The first 20 answers, and any action type with fewer than 3 approvals. Imported answers count, but at least 6 answers and 1 approval per type must come from this agent
- `amountUsd` at or above `limits.maxUsd`
- When fewer than 2 approved actions of that type were at least as large and as unfamiliar (address, app and token age)
- When the automatic total of the UTC day would pass `limits.maxAutoUsdPerDay`. Actions the user approves do not count
- Unlimited token approvals: `unlimited: true`, or an `amount` of `max`, `unlimited` or 2^96 - 1 and above. Very large token amounts can therefore ask too
- Over 5,000 USD, a fee over 12 USD or slippage over 5%, because the model cannot tell larger values apart
- Any error, missing amount or unreadable model file
- When the model is less than 95% sure, unless the exception below applies: at least 3 equally or more risky actions of that type were approved. Also a random 5% of the actions that could run
- When one of the 3 most similar past actions of the same type was declined, with the same exception
- After the owner declined an action that would have run automatically, until the model gets 5 answers in a row right for that action type

"Equally or more risky" compares every input. The exception never applies to a new address, a new app or a token younger than about 18 days. It also needs a model that predicts approval, and at most 1 declined action per 6 of those approvals that was equally or less risky.

## What runs is what was approved

WIYREN copies the arguments when `run` is called. The user sees that copy, and that copy runs. Later changes to your object have no effect, and your function gets the copy, not the original. Functions and class instances, such as a wallet client, are passed through as they are, so keep amounts and addresses in plain objects.

WIYREN does not read the transaction itself. It trusts the type, amount and address your agent reports. If those are wrong, the limits do not help, so build the action from the same data you sign.

## How it learns

A new version trains in the background. The old and new versions both guess before the owner answers. The first version must get at least 8 of 10 answers right before it is used. A later version replaces the current one only if it got more of the same 10 answers right. If a version gets clearly worse, WIYREN returns to the previous one, or goes back to asking.

It learns only from real answers, never from its own automatic actions. An owner who approves without reading will teach it bad habits.

The model has 14 inputs: 8 about the action and 6 for its type.

## For the owner

`pause(user)`, `resume(user)`, `status(user)`, `wrong(user, id)` for an automatic action that should have asked (the id comes from `onAuto`), `forget(user)` to delete everything, and `exportModel(user)`.

## Use a model that was trained elsewhere

`importModel(user, model)` brings in a model that the same user trained in another agent. It has `id`, `version`, `slots`, `layers`, `examples` and, if the user agrees, `contacts`. It starts as a version under test. Its answers count toward the first 20 answers and the 3 approvals per type, but at least 6 answers and 1 approval per type must come from this agent. The trial and the limits of this agent still apply. Contacts are used only when they are given.

`exportAnswers(user)` returns only the answers given in this agent.

A newer version is tested again while the current one stays in use. An older version is refused. `status(user).imported` shows `testing`, `passed`, `failed` or `stopped`.

## Data

Answers and approved addresses stay in `./wiyren-data` on your machine, one file per user. Nothing is sent to WIYREN. Run one process per folder, or pass your own `storage` with `get`, `set` and `delete`, and handle each user in one process at a time.

## Use a model saved on wiyren.com

Needs Node 20 or newer. Save a model in [the app](https://wiyren.com/app), open **Your agent**, and create a key for the agent.

```js
import { createWiyren } from 'wiyren';
import { useSavedModel } from 'wiyren/saved';

const wiyren = createWiyren();
const { state } = await useSavedModel(wiyren, { user: 'owner', key: process.env.WIYREN_KEY });
```

`state` is `updated`, `current`, `removed` or `unreachable`. In every case the agent continues with what it already has. The storage holds locked files only, and the key opens the file on your machine. The app teaches the action types `send`, `buy` and `sell`, so use the same names. The agent's own answers are not sent back.

### An agent that other people use

Create a project in the app under **Building for others**. The developer key alone opens nothing. Each user allows access to their own model.

```js
import { askForModel, useSavedModel } from 'wiyren/saved';

const request = await askForModel({ projectKey: process.env.WIYREN_PROJECT_KEY });
showToUser(request.link, request.code);

const answer = await request.wait();
if (answer.state === 'allowed') await useSavedModel(wiyren, { user: 'user-123', key: answer.agentKey });
```

The user compares the code in your agent with the code in the app. Keep every key on your server.

## Security

See [SECURITY.md](SECURITY.md).

## License

[Apache 2.0](LICENSE)
