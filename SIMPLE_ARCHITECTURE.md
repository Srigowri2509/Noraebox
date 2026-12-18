# Noraebox — Simple System Architecture

## What Noraebox Is

Noraebox is a karaoke-room system made of three connected apps:

1. **Admin App** — used by staff.
2. **Tablet App** — used by guests inside the room.
3. **Display App** — shown on the room television or large screen.

A central Noraebox system keeps all three apps updated with the same room, session, song, order, and device information.

```text
                         NORAEBOX SYSTEM

                    Central Noraebox System
               Rooms • Sessions • Songs • Orders
                         /      |      \
                        /       |       \
               Admin App   Tablet App   Display App
                 Staff       Guests       Room TV
```

## 1. Admin App — Staff Control

The Admin App is the control centre for the venue.

Staff can:

- See every karaoke room and whether it is free or active.
- Assign a tablet and display to the correct room.
- Start and cancel sessions.
- Choose a standard session duration of 1 hour, 1.5 hours, or 2 hours.
- Add extra time directly when needed.
- Schedule an extension choice for the guest.
- Receive food orders from rooms.
- Review songs requested by guests.
- See when a room's session has ended.

### Session extension choices

Staff can select one of two extension types:

- **Normal:** 30 minutes or 1 hour.
- **Free trial:** 1 hour or 1.5 hours.

The choice is sent to the correct room but does not interrupt the session immediately. It appears on that room's display only when 5 minutes or less remain.

## 2. Tablet App — Guest Controls

The Tablet App is the guest's main way to use Noraebox.

Guests can:

- Search for songs by title, artist, album, or language.
- See suggestions while typing.
- Filter songs by language.
- Browse playlists.
- Load songs supplied with a booking.
- Add one song or an entire playlist to the queue.
- Rearrange or remove queued songs.
- See personalized song recommendations.
- Start singing when the room is ready.
- Skip to the next queued song.
- Suggest a missing song to the Noraebox team.
- Browse the food menu and place a room order.
- See the current food order and add more items.

**Order Now opens only when the guest presses it.** It does not open automatically.

## 3. Display App — Room Screen

The Display App is the karaoke screen seen by everyone in the room.

It shows:

- The assigned room name.
- The current karaoke video.
- The next song.
- The remaining session time.
- Extension choices during the final five minutes.
- A final list of songs played during the session.

The room remote can:

- Pause or resume the song.
- Move backward by 10 seconds.
- Move forward by 10 seconds.

The upcoming song is prepared in advance. When a guest skips, the current song stays visible until the next song is ready, reducing blank-screen time.

## 4. Central Noraebox System

The central system keeps the venue organized. It holds and shares:

- Rooms and their current availability.
- Tablet and display assignments.
- Active sessions and remaining time.
- The song library.
- Song queues and the song currently playing.
- Playlists and recommendations.
- Songs played during each session.
- Guest song suggestions.
- Food menus and room orders.
- Extension choices.

This allows an action in one app to appear in the other apps. For example, when a guest adds a song on the tablet, the display knows which song should play next and staff can still see the room's active session.

## How a Normal Session Works

### Step 1 — Prepare the room

1. Staff assign the tablet and display to the same room.
2. Both devices show the selected room.
3. The room remains available until staff start a session.

### Step 2 — Start the session

1. Staff open the room in the Admin App.
2. Staff choose the session duration.
3. The timer begins.
4. The Tablet App becomes available for song selection.
5. The Display App shows the room and session time.

### Step 3 — Choose songs

1. Guests search, browse playlists, or use recommendations.
2. Guests add songs to the queue.
3. The queue shows the planned singing order.
4. Guests can rearrange or remove songs before they play.

### Step 4 — Start singing

1. The first queued song is started from the Tablet App.
2. The Display App plays the karaoke video.
3. The next song is prepared in the background.
4. When a song finishes, the following queued song begins.

### Step 5 — Control playback

- Guests can skip from the Tablet App.
- The room remote can pause, resume, or move 10 seconds backward or forward.
- When skipping, Noraebox waits for the replacement song to be ready before removing the current video from the screen.

### Step 6 — Offer an extension

1. Staff choose Normal or Free Trial in the Admin App.
2. Noraebox remembers the choice for that room.
3. When 5 minutes or less remain, the Display App asks the guest whether they want more time.
4. The guest chooses one of the available durations or selects **Not now**.
5. If accepted, the room timer is extended.

### Step 7 — End the session

1. The session ends when its time reaches zero or staff cancel it.
2. Karaoke playback stops.
3. The Display App shows the songs played during the session.
4. The room returns to an available state for the next booking.

## Food Ordering Flow

1. The guest presses **Order Now** on the Tablet App.
2. The guest browses the menu and adds items.
3. The guest reviews and places the order.
4. Staff receive the order in the Admin App.
5. The guest can see the active order and add more items if needed.

Food ordering is separate from karaoke playback, so placing an order does not stop the song or change the queue.

## Song Suggestion Flow

1. A guest searches for a song.
2. If Noraebox cannot find it, the guest can enter the artist and suggest the song.
3. Staff can review the suggestion later.
4. The request does not enter the active queue because the song is not yet in the library.

## Playlists and Recommendations

### Playlists

- Playlists group songs for easier browsing.
- Guests can open a playlist and choose individual songs.
- Guests can add the complete playlist to the queue.
- A booking playlist can be loaded using the code supplied with the booking.

### Recommendations

- Noraebox suggests songs based on the room's queue and recent guest choices.
- Recommendations change as guests select different songs.
- Language preferences are considered when suitable songs are available.

## Room and Device Assignment

- Each tablet and display should be assigned to the same physical room.
- A device should not control a different active room accidentally.
- Staff can remove an assignment and choose another room when a device is moved.
- Room assignments are kept separate so one room's queue, timer, extensions, and orders do not appear in another room.

## When Something Is Temporarily Unavailable

- If a song is still getting ready, the Display App keeps the current screen visible instead of immediately going blank.
- If the connection briefly drops, the apps try to reconnect and refresh the current room information.
- If a requested song is unavailable, guests can submit it as a suggestion.
- If no song is queued, the Display App remains on the Noraebox room screen until another song is selected.

## Complete Overview

```text
STAFF                              GUESTS                         ROOM SCREEN

Choose room                       Search songs                   Show room
Assign devices                    Browse playlists               Play videos
Start session          →          Build queue          →         Show next song
Set duration                      Start or skip                  Show time left
Offer extension        →          Choose extra time    →         Show extension
Receive food order     ←          Place food order               Keep playing
Review song request    ←          Suggest missing song           Show final history

                         Central Noraebox System
                   keeps the three apps synchronized
```

## Summary

Noraebox gives staff control of rooms and sessions, gives guests a simple way to choose songs and order food, and gives each room a dedicated karaoke display. Every part works together around the same assigned room so the timer, queue, playback, extensions, orders, and session history remain coordinated.
