# sowel-plugin-lg-webos

Sowel integration for **LG webOS TVs**, over the local network: no LG account, no cloud. It drives several TVs
of different models; one that is off or fails never stops the others.

> Tried on one 2020 LG TV, without Sowel: pairing, sources, volume, mute, turning off and on.
> The remote control keys were tried on that TV with a separate script, not with the plugin yet.

## Setup

1. Give each TV a fixed address in your router.
2. On the TV, allow it to be turned on from the network. The setting's name changes with the model, for
   example **Turn on via Wi-Fi** or **Mobile TV On**.
3. In Sowel, open **Connections > Add** and choose **LG webOS TV**. List the TVs, separated by commas:

   ```
   Living room = <its IP address>, Bedroom = <its IP address>
   ```

4. Turn each TV on, start the integration and accept the request on the screen within two minutes.

A request that is refused or not answered is not shown again until you restart the integration. The name is
the device's id in Sowel: a TV renamed here is a new device, paired again.

### Sowel in Docker

Turning a TV on needs a broadcast signal, which does not leave Docker's default bridge network. Everything
else works on the bridge, including turning the TV off. On Linux, there are two ways out. Neither has been
tried with this plugin yet.

**The host's network**, the simplest. Sowel then reaches InfluxDB and the MQTT broker through `localhost`:
[Sowel's deployment guide](https://github.com/mchacher/sowel/blob/main/docs/technical/deployment.md) shows what to
change in the compose file.

**A second network, `macvlan`**, which gives Sowel its own address at home and keeps the bridge for the other
containers. Add this to the compose file:

```yaml
services:
  sowel:
    networks:
      default:
      home:
        ipv4_address: <a free address, outside the range your router hands out>

networks:
  home:
    driver: macvlan
    driver_opts:
      parent: <the server's network interface, such as eth0>
    ipam:
      config:
        - subnet: <your home network, as address/prefix>
          gateway: <your router's address>
```

Before you choose it:

- From the devices at home, open Sowel at its new address, port 3000. The server's own address may stop
  answering them, because Sowel now replies through the other network.
- Sowel and the server can no longer reach each other over the home network. In Sowel's settings, replace the
  server's address with `host.docker.internal` or a container's name.
- It needs a wired server: most Wi-Fi networks refuse it.

Docker Desktop (macOS, Windows) runs containers in a virtual machine: neither way is reliable there. Run Sowel
outside Docker, or turn the TV on by other means.

## What Sowel gets

- **On/off**. A TV that does not answer is shown as off, since a TV goes silent a minute after it is turned
  off. When it does not turn on, Sowel raises an alarm and keeps it off, so that you can try again. It is shown
  offline when it cannot be turned on from the network at all.
- **Source**: live TV, the inputs and the apps, by the names the TV gives them. Choosing one turns the TV on
  first.
- **Volume and mute**, when the TV reports them. With an external sound system it may not.
- **Channel**, on live TV.
- **Remote keys**: arrows, OK, back, home, playback, channel, volume and digits.

A TV turned on with its own remote shows in Sowel within about 30 seconds.

## Privacy

- The plugin talks only to the addresses you list, which must belong to a private network.
- The pairing key gives control of the TV. Sowel hides it on screen and in its audit log, but stores it **in
  clear** in its database and its backups, with the TV's MAC addresses: keep both private.
- The connection is encrypted, but the TV signs its own certificate, so its identity cannot be checked.
- The logs never hold an address, a MAC address or a key.

To take Sowel's access away, remove it on the TV, or empty **Pairing keys** to forget the TVs in Sowel.

## Limits

- Other makes are not supported.
- A TV too old to report its state counts as on while it answers.
- Whether the keys reach a set-top box connected by HDMI depends on the TV and the box.

## Development

`npm test`, `npm run build`.

## License

AGPL-3.0. Not affiliated with LG Electronics.
