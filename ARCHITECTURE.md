# Norebox Karaoke System - Complete Architecture Overview

For a complete plain-language explanation, see [`SIMPLE_ARCHITECTURE.md`](SIMPLE_ARCHITECTURE.md).

## Current Release Snapshot

- **Documentation version:** 1.1
- **Last updated:** 2026-11-24
- **Applications:** Admin App, Tablet App, Display App, and FastAPI backend
- **Latest Android artifacts:** Display App APK 89 and Tablet App 1.0.1 release APK

### Version History

For a non-technical summary of Noraebox releases and customer-facing improvements, see [`VERSION_HISTORY.md`](VERSION_HISTORY.md).

## 🏗️ System Architecture

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  Admin-App  │     │ Tablet-App  │     │ Display-App │
│  (React)    │     │  (React)    │     │  (React)    │
│  Port: 5174 │     │  Port: 5173 │     │  Port: 5175 │
└──────┬──────┘     └──────┬──────┘     └──────┬──────┘
       │                   │                   │
       │                   │                   │
       └───────────────────┼───────────────────┘
                           │
                    ┌──────▼──────┐
                    │   Backend   │
                    │  (FastAPI)  │
                    │ Port: 8000  │
                    └──────┬──────┘
                           │
                    ┌──────▼──────┐
                    │  AWS RDS    │
                    │ PostgreSQL  │
                    └─────────────┘
                           │
                    ┌──────▼──────┐
                    │   AWS S3    │
                    │ (File Store)│
                    └─────────────┘
```

---

## 📱 Applications

### 1. **Admin-App** (Port 5174)
**Status: ✅ WORKING** (Requires backend running)

**Purpose:** Manage rooms, sessions, and device assignments

**Features:**
- ✅ View all rooms from database
- ✅ Select room and set session timing (hours/minutes)
- ✅ Standard session quick-select options: 1 hour, 1.5 hours, and 2 hours
- ✅ View room status (FREE/Active with timer)
- ✅ Assign/unassign devices to rooms
- ✅ Prevent duplicate room assignments (validation)
- ✅ Schedule a Normal or Free Trial extension choice for the room display
- ✅ Normal extension options: 30 minutes or 1 hour
- ✅ Free Trial extension options: 1 hour or 1.5 hours
- ✅ Auto-refresh every 2 seconds
- ✅ Auto-end session when timer reaches 0

**Connection:**
- API Base: `http://localhost:8000`
- Polls: `/rooms` every 2 seconds
- Polls: `/devices` every 2 seconds

**Key Components:**
- `Dashboard.jsx` - Main room management interface
- `RoomSquare.jsx` - Room card display
- `RoomModal.jsx` - Session timing selection
- `Header.jsx` - Navigation

---

### 2. **Tablet-App** (Port 5173)
**Status: ✅ WORKING** (Requires backend running)

**Purpose:** User interface for browsing songs, adding to queue, and starting playback

**Features:**
- ✅ Room selection (via device registration)
- ✅ Browse songs from database
- ✅ Redesigned search by title, artist, album, and language
- ✅ Live song, artist, and album suggestions while typing
- ✅ Filter by language dropdown
- ✅ View top artists with images from database
- ✅ Personalized song recommendations based on queue and guest selections
- ✅ Suggest a missing song and optional artist when search returns no matches
- ✅ Browse curated playlists and open their songs
- ✅ Add an entire playlist to the room queue
- ✅ Add songs to queue (allows duplicates)
- ✅ Remove songs from queue
- ✅ View current queue
- ✅ "Ready to Sing?" button to start playback
- ✅ Skip to next song
- ✅ Browse and place room-service food orders through **Order Now**
- ✅ View the active food order and add more items
- ✅ Food ordering opens only from an explicit guest action; it does not auto-open
- ✅ Auto-refresh queue every 2 seconds

**Connection:**
- API Base: `http://localhost:8000`
- Device registration: `POST /devices/register`
- Fetches songs: `GET /songs` and `GET /songs/languages`
- Queue management: `GET /rooms/{id}/queue`, `POST /rooms/{id}/queue/add`, `POST /rooms/{id}/queue/remove`
- Playback: `POST /rooms/{id}/playback/start_next`

**Key Components:**
- `Home.jsx` - Main song browsing interface
- `SearchBar.jsx` - Filter controls
- `SearchResults.jsx` - Song list display
- `Playlists.jsx` - Playlist rail and playlist selection
- `BookingSongCodePanel.jsx` - Load a booking playlist from its code
- `FoodOrderModal.jsx` - Food menu, cart, ordering, and active-order status
- `TopArtists.jsx` - Top artists grid
- `QueueList.jsx` - Current queue
- `ReadyToSing.jsx` - Play/Skip controls

---

### 3. **Display-App** (Port 5175)
**Status: ✅ WORKING** (Requires backend running)

**Purpose:** Display video playback and session timer on large screen

**Features:**
- ✅ Room selection screen
- ✅ Polls room status every 2 seconds
- ✅ Auto-plays video when `current_song_id` changes
- ✅ Displays session timer (countdown from `started_at + total_minutes`)
- ✅ Timer only shows when song is playing
- ✅ Shows next song banner
- ✅ Shows default background when session ends
- ✅ Calls `/playback/ended` when video finishes
- ✅ Auto-starts next song if queue has items
- ✅ Remote playback controls: pause/resume, rewind 10 seconds, and fast-forward 10 seconds
- ✅ End-of-session screen listing the songs played during the session
- ✅ Downloads/caches the upcoming song in the background on supported native displays
- ✅ Keeps the current song visible until a skipped-to song is ready to play
- ✅ Receives room-specific extension requests over WebSocket
- ✅ Shows a scheduled extension popup only when 5 minutes or less remain
- ✅ Supports Normal (30/60 minutes) and Free Trial (60/90 minutes) choices

**Connection:**
- API Base: `http://localhost:8000`
- Room selection: `GET /rooms`
- Room status: `GET /rooms/{id}` every 2 seconds
- Song details: `GET /songs/{id}`
- Queue: `GET /rooms/{id}/queue`
- Playback end: `POST /rooms/{id}/playback/ended`
- Extension channel: `WS /ws/display/{room_id}`

**Key Components:**
- `Display.jsx` - Main display logic
- `VideoPlayer.jsx` - Video playback component
- `PlaybackControls.jsx` - Android TV and Samsung/Tizen remote media controls
- `SessionHistoryModal.jsx` - Current/final session song history
- `Navbar.jsx` - Timer display
- `NextBanner.jsx` - Next song preview
- `RoomSelection.jsx` - Room selection screen

---

## 🔧 Backend (FastAPI)

**Status: ✅ IMPLEMENTED** (Must be running for apps to work)

**Base URL:** `http://localhost:8000`

**Start Command:**
```bash
cd backend
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

### API Endpoints

#### **Songs** (`/songs`)
- ✅ `GET /songs` - List all songs with artist data (JOIN with artists table)
- ✅ `GET /songs?search={query}` - Search songs by title, artist, album, language, or singer
- ✅ `GET /songs/languages` - Get unique languages
- ✅ `GET /songs/{song_id}` - Get single song with artist data
- ✅ `POST /songs/upload` - Upload new song (not used by frontend)

**Note:** All `file_url` values are **AWS S3 presigned URLs** generated on-demand. The database stores only the S3 object key (e.g., `Undipova.mp4`), and the backend generates temporary signed URLs when serving songs.

**Response Format:**
```json
[
  {
    "id": 11,
    "title": "Song Title",
    "album": "Album Name",
    "language": "English",
    "file_url": "https://noraebox-audio-storage.s3.ap-south-2.amazonaws.com/Undipova.mp4?X-Amz-...",
    "artist": "Artist Name",
    "artist_image": "https://..."
  }
]
```

#### **Rooms** (`/rooms`)
- ✅ `GET /rooms` - List all rooms
- ✅ `GET /rooms/{room_id}` - Get room status (with auto-end logic)
- ✅ `GET /rooms/{room_id}/status` - Alias for get_room
- ✅ `PUT /rooms/{room_id}/status` - Update room status
- ✅ `PUT /rooms/{room_id}/current` - Set current song
- ✅ `POST /rooms/{room_id}/start` - Start session (sets `total_minutes`, `started_at`, `is_active`)
- ✅ `POST /rooms/{room_id}/end` - End session (resets all session fields)
- ✅ `POST /rooms/{room_id}/extension-prompt` - Schedule a Normal or Free Trial choice on the connected room display

**Extension prompt payloads:**

```json
{
  "prompt_type": "normal"
}
```

- `normal` broadcasts options `[30, 60]`
- `free_trial` broadcasts options `[60, 90]`
- The Display App stores the request and presents it when the current session reaches the final five minutes.

**Auto-End Logic:**
- When `GET /rooms/{id}` is called, checks if `(now - started_at) >= (total_minutes * 60)`
- If expired, automatically ends session and clears queue

#### **Queue** (`/rooms/{room_id}/queue`)
- ✅ `GET /` - Get queue (returns flat array of songs with artist data)
- ✅ `POST /add` - Add song to queue
- ✅ `POST /remove` - Remove song by position
- ✅ `DELETE /{queue_item_id}` - Remove by ID
- ✅ `POST /pop` - Pop first item (not used)

**Response Format:**
```json
[
  {
    "id": 11,
    "title": "Song Title",
    "artist": "Artist Name",
    "artist_image": "https://...",
    "file_url": "https://..."
  }
]
```

#### **Playback** (`/rooms/{room_id}/playback`)
- ✅ `POST /start_next` - Start next song from queue
  - Pops first queue item
  - Sets `current_song_id`, `current_song_start_time`, `status = "playing"`
  - Returns full song object with artist data
- ✅ `POST /ended` - Handle playback end
  - Increments `songs.play_count`
  - Auto-starts next song if queue not empty
  - Sets room to idle if queue empty
- ✅ `POST /event` - Log playback event (not used by frontend)

#### **Devices** (`/devices`)
- ✅ `POST /register` - Register device (tablet/display)
- ✅ `GET /` - List all devices with room assignments
- ✅ `GET /{device_id}` - Get device details
- ✅ `PUT /{device_id}/assign` - Assign/unassign device to room
  - **Validation:** Prevents duplicate room assignments
  - Returns error if room already assigned to another device

---

## 🗄️ Database (AWS RDS PostgreSQL)

**Status: ✅ CONNECTED** (via SQLAlchemy)

**Infrastructure:** AWS RDS PostgreSQL instance in `ap-south-2` region

### Tables

1. **`rooms`**
   - `id` (UUID, primary key)
   - `name` (text)
   - `is_active` (boolean)
   - `status` (text: "idle", "playing", "finished")
   - `started_at` (timestamp)
   - `total_minutes` (integer)
   - `current_song_id` (integer) - **⚠️ MUST BE INTEGER, NOT UUID**
   - `current_song_start_time` (timestamp)

2. **`songs`**
   - `id` (integer, primary key)
   - `title` (text)
   - `album` (text)
   - `language` (text)
   - `file_url` (text)
   - `play_count` (integer)
   - `artist` (text) - fallback field

3. **`artists`**
   - `id` (UUID, primary key)
   - `name` (text, unique)
   - `image_url` (text)

4. **`song_artists`** (junction table)
   - `song_id` (integer, foreign key → songs.id)
   - `artist_id` (UUID, foreign key → artists.id)

5. **`queue_items`**
   - `id` (UUID, primary key)
   - `room_id` (UUID, foreign key → rooms.id)
   - `song_id` (integer, foreign key → songs.id)
   - `position` (integer)
   - `added_by` (text)

6. **`devices`**
   - `id` (UUID, primary key)
   - `device_uuid` (text, unique)
   - `name` (text)
   - `room_id` (UUID, foreign key → rooms.id, nullable)
   - `meta` (jsonb)

7. **`playback_events`**
   - `id` (UUID, primary key)
   - `room_id` (UUID)
   - `song_id` (integer)
   - `event_type` (text)
   - `timestamp` (timestamp)

---

## ☁️ AWS Services

### **AWS S3 (File Storage)**
**Status: ✅ CONFIGURED**

**Purpose:** Store and serve song video files (MP4)

**Configuration:**
- **Bucket:** `noraebox-audio-storage` (configured via `S3_BUCKET_NAME` env var)
- **Region:** `ap-south-2` (configured via `AWS_REGION` env var)
- **Access:** Private bucket with presigned URLs
- **URL Format:** `https://noraebox-audio-storage.s3.ap-south-2.amazonaws.com/{key}?X-Amz-...`

**How It Works:**
- Song `file_url` in database stores only the S3 object key (e.g., `Undipova.mp4`)
- Backend generates presigned URLs on-demand when serving songs via `/songs` endpoints
- Presigned URLs expire after 1 hour (configurable via `S3_SIGNED_URL_EXPIRATION`)
- Uses AWS IAM role for authentication (no access keys needed in production)

**Backend Service:** `app/s3_service.py`

### **AWS RDS (Database)**
**Status: ✅ CONFIGURED**

**Purpose:** PostgreSQL database for all application data

**Configuration:**
- **Engine:** PostgreSQL
- **Region:** `ap-south-2`
- **Connection:** Via `DATABASE_URL` environment variable
- **Format:** `postgresql://user:password@rds-endpoint:5432/database`

**Backend Service:** `app/db.py`

---

## 🔄 Complete Flow

### 1. **Initial Setup**
```
1. Admin starts backend server
2. Admin opens admin-app → sees all rooms
3. Tablet/Display devices register via POST /devices/register
4. Admin assigns devices to rooms (one device per room)
```

### 2. **Session Start (Admin)**
```
1. Admin clicks room → RoomModal opens
2. Admin selects hours/minutes (e.g., 1 hour)
3. Admin clicks "Confirm"
4. Backend: POST /rooms/{id}/start
   - Sets total_minutes = 60
   - Sets started_at = now()
   - Sets is_active = true
   - Sets status = "idle"
   - Clears queue and current_song_id
5. Room shows as ACTIVE with timer
```

### 3. **Song Queueing (Tablet)**
```
1. User browses/search songs in tablet-app
2. User clicks song → adds to queue
3. Backend: POST /rooms/{id}/queue/add
   - Inserts into queue_items with position
4. Queue updates in tablet-app (polls every 2s)
5. User can add duplicate songs (allowed)
6. User can remove songs from queue
```

### 4. **Playback Start (Tablet → Display)**
```
1. User clicks "Ready to Sing?" button
2. Backend: POST /rooms/{id}/playback/start_next
   - Pops first queue item
   - Sets current_song_id = popped_song_id
   - Sets current_song_start_time = now()
   - Sets status = "playing"
3. Display-app polls /rooms/{id} every 2s
4. Display detects current_song_id changed
5. Display fetches song: GET /songs/{id}
6. Display plays video from file_url
7. Timer starts showing (calculated from started_at + total_minutes)
```

### 5. **Playback End (Display → Auto-Continue)**
```
1. Video ends in display-app
2. Display calls: POST /rooms/{id}/playback/ended
3. Backend:
   - Increments songs.play_count
   - Checks if queue has more items
   - If queue not empty → auto calls start_next
   - If queue empty → sets status = "idle", current_song_id = NULL
4. Display polls again → sees new current_song_id or NULL
5. If new song → plays automatically
6. If NULL → shows default background
```

### 6. **Session End (Auto)**
```
1. Timer reaches 0 (calculated: (now - started_at) >= total_minutes * 60)
2. Backend auto-ends in GET /rooms/{id}:
   - Sets is_active = false
   - Sets status = "idle"
   - Clears started_at, total_minutes, current_song_id
   - Clears queue_items
3. Admin-app polls → sees room as FREE
4. Display-app polls → shows default background
5. Tablet-app → can't add songs (room inactive)
```

---

## ✅ Working Features

- ✅ All three apps connect to backend
- ✅ Backend connects to PostgreSQL database
- ✅ Room management (view, start, end sessions)
- ✅ Device registration and assignment
- ✅ Duplicate room assignment prevention
- ✅ Song browsing and search
- ✅ Live search suggestions and missing-song requests
- ✅ Personalized song recommendations
- ✅ Curated and booking-code playlists
- ✅ Queue management (add, remove, view)
- ✅ Playback control (start, skip, auto-continue)
- ✅ TV remote pause/resume and 10-second seek controls
- ✅ End-of-session played-song summary
- ✅ Background next-song caching and faster skip handoff
- ✅ Timer display (countdown from session start)
- ✅ Auto-session end when timer expires
- ✅ Scheduled Normal and Free Trial extension choices
- ✅ Tablet room-service ordering without automatic modal interruption
- ✅ Artist images from database
- ✅ Language filtering
- ✅ Top artists display

---

## ⚠️ Known Issues / Requirements

1. **Backend Must Be Running**
   - All apps require backend at `http://localhost:8000`
   - Apps show error messages if backend is down

2. **Database Schema**
   - `rooms.current_song_id` MUST be INTEGER (not UUID)
   - If it's UUID, you'll get: `invalid input syntax for type uuid: "11"`

3. **Polling and WebSockets**
   - Room, queue, session, and playback state primarily use polling.
   - Room-specific extension requests use `WS /ws/display/{room_id}` for immediate delivery to the correct display.
   - The display schedules the received choice locally until the session reaches five minutes remaining.

4. **Room Selection**
   - Display-app requires room selection on first load
   - Can enter room ID manually if backend is down

---

## 🚀 To Run the System

### 1. Start Backend
```bash
cd backend
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

### 2. Start Admin-App
```bash
cd admin-app
npm run dev
# Opens on http://localhost:5174
```

### 3. Start Tablet-App
```bash
cd tablet-app
npm run dev
# Opens on http://localhost:5173
```

### 4. Start Display-App
```bash
cd display-app
npm run dev
# Opens on http://localhost:5175
```

---

## 📊 System Status Summary

| Component | Status | Notes |
|-----------|--------|-------|
| Backend Server | ✅ Ready | Must be running |
| Database Connection | ✅ Working | Via AWS RDS (PostgreSQL) |
| Admin-App | ✅ Working | Needs backend |
| Tablet-App | ✅ Working | Needs backend |
| Display-App | ✅ Working | Needs backend |
| Room Management | ✅ Working | Full CRUD |
| Session Management | ✅ Working | Start/End/Auto-end |
| Queue Management | ✅ Working | Add/Remove/View |
| Playback Control | ✅ Working | Start/Skip/Auto-continue |
| TV Remote Controls | ✅ Working | Pause/resume and ±10-second seek |
| Session Song Summary | ✅ Working | Final screen lists songs played during the session |
| Next-Song Cache | ✅ Working | Native display background download and local playback preference |
| Timer Display | ✅ Working | Countdown from session start |
| Extension Prompts | ✅ Working | Normal and Free Trial choices at five minutes remaining |
| Device Assignment | ✅ Working | With duplicate prevention |
| Food Ordering | ✅ Working | Opens only when the guest selects Order Now |
| Song Browsing | ✅ Working | Redesigned search, filters, and live suggestions |
| Recommendations | ✅ Working | Personalized from queue and selection behavior |
| Song Suggestions | ✅ Working | Guests can request missing songs |
| Playlists | ✅ Working | Curated lists, booking codes, and add-all-to-queue |
| Artist Images | ✅ Working | From database |

---

## 🔍 Testing Checklist

- [ ] Backend starts without errors
- [ ] Admin-app shows all rooms
- [ ] Admin can start session with timing
- [ ] Tablet-app shows songs from database
- [ ] Tablet-app can add songs to queue
- [ ] Recommendations respond to queued and selected songs
- [ ] A missing search result can be submitted as a song suggestion
- [ ] A playlist opens and can be added to the queue
- [ ] Display-app shows room selection
- [ ] Display-app connects to same room as tablet
- [ ] Play button in tablet starts video in display
- [ ] Timer shows and counts down correctly
- [ ] Normal extension prompt offers 30 minutes and 1 hour at five minutes remaining
- [ ] Free Trial extension prompt offers 1 hour and 1.5 hours at five minutes remaining
- [ ] Skipping keeps the current song visible until the next song is ready
- [ ] TV remote can pause/resume and seek backward/forward by 10 seconds
- [ ] The final display screen lists songs played during the session
- [ ] Food ordering can place an order and show its active status
- [ ] Order Now does not open without a guest tap
- [ ] Session auto-ends when timer reaches 0
- [ ] No two devices can be assigned to same room

---

**Last Updated:** 2026-11-24
**Architecture Version:** 1.1

