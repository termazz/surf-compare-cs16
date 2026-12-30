# Using the viewer

The settings (⚙, top right) hold every switch below and a short version of this page.

| Action | What happens |
|---|---|
| Left-click a run's line | That run's player jumps to the clicked spot; every other run shows where it was at that same moment of the timer |
| Right-click a run's line or the map | Adds a **gate** across the run there, as many as you like. Gates are numbered in route order and slice every run into segments (start → 1 → 2 → … → finish); the stats panel shows each segment, with the time against the "time gap to" run: **splits** (the default) is one row per segment and one column per run, each cell tinted by its gap (green faster, red slower), the fastest per row underlined in gold, plus a best column and the sum of best; switch it to time per segment, or gap / time at each gate. **details** has distance, speeds and sync per segment. Kept in the link and remembered per map in this browser |
| stats → **ramps** | Two runs, ramp by ramp, no gates needed: the time one gains or loses on the other on each ramp, its speed and height where the other one boards, its speed where it leaves, and how much further it travels. Click a ramp to go there; its line from above, height and speed are drawn beside the table (thick = on the ramp) |
| Right-click a gate's number, or × in the gate list | Removes that gate ("clear" removes all) |
| Left-click a gate's number (in the view or the gate list) | Selects it: drag inside it to move it, drag an edge dot to resize that side (width and height separately), Shift+drag to slide it along the route, or type its width / height in the gate list. Esc or "done" lets go. The size counts for which passes go through it and is kept in the link |
| New gate size (settings) | The size of new gates (and of gates not resized yet) |
| all runs (above the run list) | Shows every run, or none. To look at one or two, switch them all off and tick those |
| Click the graphs | Left: jump to that point along the route (the fastest run there). Right: a gate there |
| **W A S D**, E / Q, Shift | Fly the camera (E up, Q down, Shift 4× faster); leaves a follow camera |
| speed graph / gap graph / stats / now (playback bar) | Show or hide each panel (remembered; the graphs start off). **now**: every run's speed, 3D speed, z, vz and energy at the playback moment |
| walls / floors / roofs (top right) | Each click: solid → see-through → hidden (surf ramps stay solid; clicks go through what isn't solid; remembered) |
| Camera menu (top right), or **F** | Starts chasing the fastest run. **chase**: the camera rides behind a run, turned along its direction of travel (smoothed, so strafing doesn't shake it); **eyes**: the player's own view (their yaw and pitch, eye height, the game's 90° field of view). **F** follows / steps to the next run, **V** switches chase and eyes, **Esc** frees the camera. In chase: drag to look around the player, wheel = distance, double-click = back behind |
| Color the lines by speed gained and lost (settings, off by default) | Every line is green where the run strafes as well as possible, grey where it gains nothing and red where it loses speed (a bad board, a wall, scraping a ramp). It goes by energy (speed and height together), so falling and climbing don't count. Remembered |
| "time gap to" (gap panel) | The run the gap graph and the gate table compare against (default: the fastest selected) |
| Space / ▶, slider | Plays all runs together / scrubs |
| Free camera moves along with the players (settings, on by default) | With the camera free, playing, stepping or scrubbing moves camera and pivot with a run, so it keeps its distance and angle: the run you last left-clicked, else the fastest. The left-click itself doesn't move the camera (the player lands where you clicked). Remembered |
| ◀ (panel title) / ☰ panel | Folds the left panel away / brings it back (remembered) |
| ← / → (Shift: 10) | Steps one game frame back / forward (frames of the followed run, else the fastest) and pauses |
| Copy the URL | The link holds the map, the selected runs and the gates, so a comparison can be shared (`cam=x,y,z,tx,ty,tz` adds a camera view). A link pasted into the open page opens too |
| Touch | One finger looks around, two zoom, a tap on a line jumps there, a finger held on it for half a second adds a gate |
