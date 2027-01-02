# webos-govee-sync

Makes a Govee light follow the picture on a **rooted LG webOS TV**. It runs on
the TV itself: no PC, no server, no HDMI box, no cloud.

![Two lights around a TV flash with the lightning in a film, then turn blue with the storm](demo.gif)

![The same lights change from teal to blue to purple and pink with the film](demo-colours.gif)

<sub>On the TV: [Hero](https://studio.blender.org/projects/hero/) and [Coffee Run](https://studio.blender.org/projects/coffee-run/), (CC) Blender Foundation, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Filmed with a phone, cropped and shortened.</sub>

```
picture -> PicCap's hyperion-webos -> sync.js -> your light (local network)
           '------------ on the TV -----------'
```

- Starts and stops with the TV
- 25 updates a second, each zone of the light with its own colour
- Ignores the black bars in films
- Two [modes](#modes): action, and calm for normal TV
- No false colours: these lights can't mix very dim ones, so dark scenes turn them off
- One small Node.js file, using the Node.js that is already on the TV

## Tested with

| | |
|---|---|
| TV | LG 50UR81006LJ |
| Light | Govee Glide H6062 (28 zones), one or two of them |
| Picture from | an Apple TV over HDMI (Netflix, YouTube, Jellyfin), HDR10 included |

That is one TV and one light. Not tested: the TV's **own** apps (protected
video may come out black), Dolby Vision, other TVs, other Govee lights. Other
lights need Govee's LAN Control and the `razer` command. If you try one, please
open an issue and say how it went.

## Before you start

- **Rooting a TV is at your own risk.** This project doesn't root anything.
- **Govee may not like it.** It emailed me about "high-frequency access" to a
  light on the local network and said that it would restrict the device. I now
  block my light's internet access in the router; it keeps working locally, but
  the Govee app can't reach it from outside.
- This is unofficial, and has nothing to do with Govee or LG.

You need:

1. A rooted TV with [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel)
   and SSH turned on in it.
2. [PicCap](https://github.com/TBSniller/piccap), installed from Homebrew
   Channel. Leave its own autostart **off**: this program starts the capture.
3. **LAN Control** turned on for the light, in the Govee Home app.
4. A fixed address for the light (a DHCP reservation in your router).
5. Node.js 11 or newer on the TV, which older TVs may not have. To check, run
   `node --version` on the TV. Mine has 16.

## Install

On your computer, make the settings file and put the light's address in it:

```sh
cp examples/around-the-tv.json config.json
```

The examples are for a light with 28 zones. If yours has another number, change
the `count` numbers (or the `at` list) so that they add up to it, see
[Layout](#layout).

Copy everything to the TV and start it (change `TV` to its address):

```sh
TV=root@192.168.1.20
tar cf - sync.js config.json webos-govee-sync | ssh $TV '
  mkdir -p /home/root/webos-govee-sync && cd /home/root/webos-govee-sync && tar xf - &&
  cp webos-govee-sync /var/lib/webosbrew/init.d/ && chmod 755 /var/lib/webosbrew/init.d/webos-govee-sync &&
  /var/lib/webosbrew/init.d/webos-govee-sync'
```

It now starts whenever the TV does. After the TV has been fully off, the lights
take about a minute, because Homebrew Channel starts late in the TV's boot.

The log is `/tmp/webos-govee-sync.log` on the TV. After changing `config.json`,
copy it again and run `/var/lib/webosbrew/init.d/webos-govee-sync` on the TV:
it stops the running copy and starts a new one. If a setting is wrong, the lights
stay off and the log says which one.

If no picture arrives for a minute the light goes off, and comes back with the
picture.

**Remove:** delete `/var/lib/webosbrew/init.d/webos-govee-sync` and
`/home/root/webos-govee-sync`, then restart the TV.

## Settings (`config.json`)

| Setting | Default | |
|---|---|---|
| `light` | | IPv4 address of the light (required, or `lights`) |
| `layout` | | which zone looks at which part of the picture (required, or `lights`) |
| `lights` | | for more than one light, see [Two lights](#two-lights) |
| `light_brightness` | 100 | brightness of the light itself, 1 to 100. Keep it high: a light that is set low has only a few steps left. Mine was at 18, and dim brown came out red, yellow and purple. It stays like this afterwards; to use the light as a lamp, set its brightness in the Govee app |
| `brightness` | 0.45 | how bright the colours are in action mode |
| `calm_brightness` | 0.4 | the same in calm mode |
| `gamma` | 1.1 | more = darker dark scenes |
| `dark` | 0.07 | scenes darker than this turn the lights off, 0.01 to 1. More = off more often |
| `saturation` | 1.2 | more = stronger colours |
| `white` | [1, 1, 1] | red, green and blue of white, 0 to 1. My light's white looked bluish next to the TV: [0.96, 1, 0.9] fixed that |
| `joints` | [] | zones after which a new section of the light starts, see below |
| `ends_meet` | false | two lights that touch with their last zones: true gives both ends the same colour |
| `fps` | 25 | |
| `backend` | `libvtcapture` | hyperion-webos video backend; other TVs may need another |
| `piccap` | PicCap's folder | where `hyperion-webos` is |
| `control` | this TV only | see below |

### Layout

A list of parts, in the order of the light's zones, starting at the end with the
cable:

```json
{ "edge": "left", "count": 8, "from": 1, "to": 0 }
```

= the next 8 zones follow the left edge of the picture, from the bottom (1) to
the top (0). For `top` and `bottom`, 0 is left and 1 is right. Optional:

- `depth`: how far into the picture to look (0.16 at the sides, 0.2 at the top
  and bottom)
- `spread`: how much of the edge each zone covers, to each side of its centre
- `at`: a list of positions instead of `count`/`from`/`to`, for uneven zones

Examples: [around the TV](examples/around-the-tv.json) and
[lying on the table](examples/on-the-table.json).

Light doesn't pass from one section of the light to the next, so two different
colours there make a hard line. `"joints": [3, 12, 21]` gives both sides of the
joints after zones 3, 12 and 21 the same colour (zones count from 0).

To see which zone is where, show a test pattern and take a photo. Blocks of 4
zones light up red, green, blue, yellow, pink, cyan and white. On the TV:

```sh
curl -d off http://127.0.0.1:8094/
node /home/root/webos-govee-sync/sync.js pattern
curl -d on http://127.0.0.1:8094/    # afterwards
```

### Two lights

Put them in a list, `lights`, each with its own `light` and `layout`, and if
needed its own `white` and `joints`. See
[examples/two-lights.json](examples/two-lights.json): one light goes up the left
side and half of the top, the other does the same on the right. The test pattern
then shows on both.

## Modes

- **Action** (the default): fast, with every detail. A new scene is there at once, and
  in a dark scene the lights are off at once. A big explosion in the middle lights the
  whole wall.
- **Calm**, for normal TV: neighbouring zones are mixed into a few soft areas, and
  colours start and stop softly, like a weight on a spring (an idea from
  [HyperHDR](https://github.com/awawa-dev/HyperHDR)). In a dark scene the lights fade to
  off in about a second. Only a sudden flash (lightning, an explosion) comes at once.

The colours are the same in both. The lights are all on, or all off in a dark scene: in a
black or very dim part of the picture a zone gets the least light that still has a clean
colour, so there are no holes in the light.

In both, a picture that stands still gives lights that stand still. To change the mode,
on the TV or [from Home Assistant](#switch-it-from-home-assistant):

```sh
curl -d 'action off' http://127.0.0.1:8094/    # calm; 'action on' = action
```

It stays like that until you change it, also after a restart.

## Switch it from Home Assistant

Let its address in with `"control": { "allow": ["192.168.1.10"] }`. There is no
password, so only list addresses you trust. Then `POST` one of these to
`http://<TV>:8094/`:

| | |
|---|---|
| `on` / `off` | now; `off` lasts until the TV is next turned on |
| `auto on` / `auto off` | whether the lights start with the TV |
| `action on` / `action off` | action or calm [mode](#modes). Stays as it is until you change it |

`GET /picture` answers with numbers about the picture on the TV now, to tune the
settings with: how bright the `edges` and the `whole` picture are, how `strong` its light is (the same, but bright parts count more), how much of it is
very `bright` or `dark` (all 0 to 1), its average `colour`, and the first zone of
the `lights` (0 to 255).

`GET /lights` answers with the colours of all zones now, a list per light, and `GET /frame` with the picture itself (.ppm).

`GET /` answers `{"on":true,"auto":true,"action":true,"fps":25}`.

```yaml
rest_command:
  tv_lights:
    url: http://192.168.1.20:8094/
    method: post
    payload: "{{ body }}"

rest:
  - resource: http://192.168.1.20:8094/
    scan_interval: 5
    binary_sensor:
      - name: TV lights on
        value_template: "{{ value_json.on }}"

template:
  - switch:
      - name: TV lights
        state: "{{ is_state('binary_sensor.tv_lights_on', 'on') }}"
        availability: "{{ has_value('binary_sensor.tv_lights_on') }}"
        turn_on:
          - action: rest_command.tv_lights
            data: { body: "on" }
          - action: homeassistant.update_entity
            target: { entity_id: binary_sensor.tv_lights_on }
        turn_off:
          - action: rest_command.tv_lights
            data: { body: "off" }
          - action: homeassistant.update_entity
            target: { entity_id: binary_sensor.tv_lights_on }
```

## Tests

`node test.js`, on a Linux computer and not on the TV. It uses a fake light and
TV, so nothing real is switched. GitHub also runs it after every push.

## Thanks

To [webosbrew](https://www.webosbrew.org/), and the authors of PicCap and
[hyperion-webos](https://github.com/webosbrew/hyperion-webos), who did the hard
part: getting the picture out of the TV.

## Licence

[MIT](LICENSE)
