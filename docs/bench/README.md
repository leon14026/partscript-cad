# Bending test

A printed beam lies on two supports, 180 mm apart. Weight hangs from its middle, and a dial indicator reads how far the middle moves. `src/fea/bench.ts` turns the readings into a stiffness.

## Parts

Print two `support.scad` and one each of `spacer.scad`, `hanger.scad` and `beam.scad`, all as they load, without supports. Use the standard 0.20 mm profile with 2 walls, 4 solid layers on top and below, and 15% infill. The rig can be any stiff filament. The beam is the thing that is tested, so note its filament and settings.

## Setting up

1. Weigh the beam. Measure its width and height near the middle.
2. Stand the supports on two tables or stacks of equal height, 5 to 14 cm apart. Push both uprights against the spacer, tape the bases down, and take the spacer out. The round tops are now 180 mm apart. Check with a ruler.
3. Lay the beam across with the same overhang at both ends, and slide the hanger to the middle, 100 mm from each end.
4. Stand the indicator on something that does not carry the weight. Its tip goes through the hole in the hanger and touches the beam, not the hanger.
5. Hang a bag on the lower bar with a cord. Put a cushion under it and keep feet and hands clear.

## Measuring

1. Weigh the hanger, cord and bag together. That is the first weight. Read the indicator.
2. Add about 500 g at a time up to 2 kg. Wait 30 seconds after each and then read. Write down the total that hangs, not only what was added.
3. Take it off in the same steps and read again.
4. Stop if anything slips. If the last reading differs from the first by more than 0.05 mm, do the whole test again.
5. Once, put the tip on the beam right above a support and hang the 2 kg. If that moves more than 0.02 mm, the supports give way and need a firmer base.

## A worked calculation

A beam of 20 × 8 mm has I = 20 × 8³ / 12 = 853.3 mm⁴. If 1000 g more moves the middle by 0.698 mm, the force is 9.81 N and

E = F × L³ / (48 × I × movement) = 9.81 × 180³ / (48 × 853.3 × 0.698) = 2001 MPa.

This is the stiffness of a solid beam that would bend as much. A printed beam with infill has less than its plastic has. `test/bench.test.ts` has the same sum with rounded readings.
