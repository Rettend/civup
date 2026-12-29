<!-- markdownlint-disable MD028 MD029 MD036 -->

# Guide

This is the short version, see the [Manual](MANUAL.md) for a more detailed explanation.

**Overview**

1. [Hosting a draft](#hosting-a-draft)
2. [Joining an existing draft](#joining-an-existing-draft)
3. [Completing a draft](#completing-a-draft)

## Hosting a draft

1. ### Run `/match create` and select a game mode

This will create a Lobby and join you as the host. The `Join` button will open the Activity.

> [!NOTE]
> The **Steam link** parameter is optional, it can be set inside the Activity too, even while the draft is ongoing, or after it's done. See [Steam lobby link](#steam-lobby-link) below.

> [!IMPORTANT]
> The Lobby is this embed and it's separate from the Activity, you can open and close the Activity and it won't affect the Lobby. Think of the Activity as another view into the same underlying lobby.

2. ### Wait for players to join

Once the Activity is open, you can see the players and the lobby settings. Drag players to move them around, and click on the `X` button next to a player to remove them. The host can move everyone, while players can only move themselves.

> [!NOTE]
>
> #### Steam lobby link
>
> Use the **Steam button** (top left) to set the steam lobby link. If set, it will turn golden and other players can click it to open the Civ lobby.
>
> ![steam button](images/steam-button.webp) ![steam button active](images/steam-button-active.webp)

> [!TIP]
> To keep the Activity open and still be able to use Discord, minimize it into a small widget.

When the lobby is full, use the `Start Draft` button.

## Joining an existing draft

If Discord Activities do not work on your device, run `/settings` and choose **Web browser**. The existing Join and Browse buttons will then return a private **Open in Browser** link. The browser uses the same CivUp lobby and draft UI and asks you to sign in with Discord the first time. Discord Activity remains the default.

There are 3 ways to join a lobby:

- **Clicking the `Join` button on the lobby embed**: this opens the Activity and adds you to the lobby.

- **Opening the Activity directly**: when someone is in the Activity, it's possible to open it directly from the text channel

This opens the **Lobby Overview** page where you can see every lobby.

> [!NOTE]
> This can also be accessed using the **Lobby Overview button** (top right)
>
> ![lobby overview button](images/lobby-overview-button.webp)

You can freely switch between lobbies by clicking on them, however, note that you will view them as a Spectator.

Click an empty seat to join. **Private lobby** tells others the host wants to play with friends. Anyone can still join either a **Public** or **Private** lobby.

![open seat](images/open-seat.webp)

- **Using the `/match join` command**: this will try to find the best open lobby for you based on your rank.

## Completing a draft

After the draft has started, it displays the current and future phases, every player has a slot, and players currently picking are highlighted.

1. ### Ban phase

The leader pool consists of a random subset of leaders, and it's shared between all players.

> [!NOTE]
> Use the small **`^` button** (bottom center) to open up the leader grid
>
> ![leader grid button](images/leader-grid-toggle.webp)

The host can set **Bans** under **Leaders** in the lobby. The default is two bans per player in FFA, three per player in 1v1, and three per team in team games. Choose zero to skip straight to picks.

In team games, the first player on each team is the captain. Only captains ban. By default, all sides ban at the same time and see the other sides’ bans once everyone has finished. With visible bans, players alternate in 1v1 and teams reverse the order each round.

Click leaders to select your bans, then click **Confirm Bans**. Right-click a leader to see details without selecting them.

Click a leader to show your team what you’d pick. You can change your choice until you lock in your pick. During your ban turn, clicks select bans instead. If you’re a captain picking for a teammate, clicks select their leader.

Only your team can see your preview. In 1v1 and FFA, only you can see it.

2. ### Pick phase

Click a leader to preview your pick. When it’s your turn, click **Confirm Pick** to lock it in.

3. ### Report the result

After the draft is complete, the Activity can be closed. When the game is done, any player from the match can select the winner by clicking on the player's leader and then `Confirm`.
