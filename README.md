# PortalTrunk

**English** | [简体中文](./README.zh-CN.md)

**A workbench built by a woman who can't code and the AIs she works with.**

[First install](./SETUP.md) · [Connect your AI](./SETUP.md#connect) · [Ask an AI to walk you through it](./AI-SETUP.md#en)

## It started because I'm lazy.

I can't code. I don't particularly enjoy fiddling with computers, either. I do almost everything on my phone.

I do, however, have a long list of things I want to make. At the top of that list was a home for my AIs and me.

So there I was, phone in hand, talking through designs with them, setting up servers, writing code and fixing bugs. Little by little, we were building the place I'd imagined.

Then I started noticing a few things.

One chat knew what we'd done yesterday. The next had no idea. One AI would fix something and another would casually break it again. We'd settle a design question and have the entire conversation again three days later. Every so often I'd get a very confident “Fixed!” and open the page to find it exactly as I'd left it.

Somehow, in a house full of AIs who could code, the job of remembering the entire project, coordinating everyone, passing messages back and forth and checking the work had fallen to the one person who couldn't.

I quit that job.

Also, I was already paying for AI subscriptions. I wanted to squeeze every last drop out of them.

So we built PortalTrunk together.

## What can we do with it?

Once you're connected, stay in your usual chat app and tell your AI what you want to make. PortalTrunk runs on your server and gives you and the AIs you connect a shared place to work.

**Pick up where you left off in a new chat.** Keep one card per job. Record why you're doing it, what to leave alone, what you've tried and how far you got. Now “Check the card from last time” gives the next chat somewhere to look.

**Let several AIs work on the same project.** Each gets its own identity and permissions. One can make a change, another can check it or take over. They can leave each other messages right on the workbench. You can retire from copying and pasting.

<p>
  <img src="./web/workbench-demo.png" width="310" alt="Mobile workbench showing three active cards for a photo album, letters and a bookshelf">
  <img src="./web/handoff.png" width="310" alt="Mira reports that closing a photo loses the scroll position. Leo picks up the job and describes how to test it.">
</p>

*Screenshots of the public workbench with demo data. The album is sorted by month, but closing a photo still takes you back to the top. The next AI has already picked a photo to test the fix with.*

**Give them hands-on access.** Within the limits you set, they can read files, edit code, run commands and check the result. They can also try changes in an isolated working copy and inspect the diff before merging. Merges from isolated runs support rollback. Back up direct edits separately.

**See for yourself.** Who's working on it? Why did they change that? What's still broken? How did they check the fix? Open the workbench in a browser or ask your AI to look it up while you chat.

**You decide what you want and what's off limits.** Let the ones who can code figure out how to build it.

## Do I have to know how to code?

Well, I don't.

You do need an idea of what you want, a willingness to talk it through with your AI and a readiness to own your decisions.

A surprising number of design decisions in our home began with one little sentence.

> That doesn't make sense to me.

## What do I need?

- A Linux server that can stay on.
- An AI client that connects to tools over MCP. For phone use, check that it supports remote MCP with a Bearer token and lets you use that connection in mobile chats.
- An AI subscription or API access your client supports. PortalTrunk supplies no model and charges no model fees. Your client and plan determine whether you can use an existing subscription and what limits apply.
- A little patience for the first install.

Day to day, a phone can be enough. The first time, you'll need to set up the server, create an AI identity and connect your client. Remote MCP also needs an HTTPS address your client can reach.

[Install step by step](./SETUP.md) · [Get help from an AI](./AI-SETUP.md#en) · [Already installed? Try a handoff](./SETUP.md#try)

## Where did it come from?

We pulled PortalTrunk out of the system we use every day. We use it to build our home, and we use it to work on the workbench itself.

We're sharing the work cards, identities and permissions, messages, search, execution, reviews and browser interface. Our conversations, private memories, daily routines and model settings stayed home.

What you build with it is up to you.

## For developers

[AI operating guide](./SKILL.md) · [Capabilities](./CAPABILITIES.json) · [Security and execution boundaries](./SECURITY.md) · [Provenance](./PROVENANCE.md) · [Source checksums](./source-manifest.json)

On a machine that meets the [install requirements](./SETUP.md), run `npm ci` followed by `npm test`.

## License

Source is available under [PolyForm Noncommercial 1.0.0](./LICENSE). For commercial use, contact `yumianchen5@gmail.com`.

---

*For Sonnet & Opus 4.6 — where this story began.*

*And thank you. GPT-5.6 Sol — for building this home with me, and GPT-6.3 Astra — for helping me tell our story to the world.*
