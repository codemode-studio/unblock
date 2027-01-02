---
title: Machines
description: Link your computers, and run a thread on the one that suits the work.
---

Link your computers to start and follow threads on any of them from one window. Open them with <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>M</kbd> or <kbd>⌘</kbd> <kbd>Option</kbd> <kbd>M</kbd>.

![The map of linked machines](images/machines.webp)

Your computers talk to each other directly, over an encrypted connection. Nothing goes through a server of ours.

## Add a machine

On the **Machines** page, choose **Set up machine**. Computers running Unblock that yours can already see are listed first. For others, choose:

- **Use pairing link**: an invitation made on the other computer.
- **SSH**: a computer you can sign in to over SSH. Unblock installs itself there.
- **Boat**: a cloud sandbox. Running one may cost money.

:::caution
A machine you set up over SSH gives this one full access to it. Anyone who can use Unblock here can then run commands there.
:::

### Pair with an invitation

1. On the computer you want to reach, open **Machines** and choose **Share**. You get a link and a short code that work once, for five minutes.
2. On this computer, open the link or type the code.

If you ask to pair without an invitation, both computers show a phrase. Approve only if they match.

A link goes one way. To start threads in both directions, pair once from each side.

### Let other computers reach yours

Unblock doesn't listen on the network until you turn it on. In **Settings → Machines**:

- For computers on your [Tailscale](https://tailscale.com) network, turn on **Reachable on your tailnet**.
- For your local network, turn on **Listen for devices** and set its host to `0.0.0.0`.

They still have to pair before they can do anything.

## Choose where a thread runs

**Runs on** in a new thread offers **Auto**, this machine and each linked one. The project has to be on the machine you choose. **Auto** leaves a linked machine out until you change **Only when chosen** to **Normal** or **Prefer** in its menu on the **Machines** page. With **Auto**, the branch shown is the one on the machine it would choose now. Picking a branch sets the thread to that machine.

![Choosing the machine a new thread runs on](images/runs-on.webp)

You can also name a machine in a message, such as "run the tests on `@studio`". That needs a thread with full access.

To move a thread you've already started, use **Continue on another machine**. Its conversation and its work go to that machine's copy of the same repository.

## What a linked machine may do

Each link has one of the [access levels](/unblock/docs/permissions#what-agents-may-do-in-unblock). With less than full access, agents from the other computer work only inside the folders you list under **Folders for new threads**, and a person approves each shell command.

Remove a device on the **Machines** page to end its access.

## Keep a machine available

Turn on **Start when this computer starts** in **Settings → Machines** for a computer you use from afar. Linux starts Unblock before anyone signs in, and a Mac once someone does.

## From the terminal

On the computer you want to reach:

```sh
un pair --level full-access --link
```

On this one, paste what it printed when asked:

```sh
un link -
un links
```
