# Bending test

A printed beam lies on two supports, 180 mm apart. Weight hangs from its middle, and calipers read how far the middle moves. `src/fea/bench.ts` turns the readings into a stiffness.

## Parts

Print two `support.scad` and one each of `spacer.scad`, `hanger.scad`, `bridge.scad` and `beam.scad`, all as they load, without supports. Use the standard 0.20 mm profile with 2 walls, 4 solid layers on top and below, and 15% infill. The rig can be any stiff filament. The beam is the thing that is tested, so note its filament and settings.

## Setting up

1. Weigh the beam. Measure its width and height near the middle.
2. Stand the supports on two tables or stacks of equal height, 5 to 14 cm apart. Push both uprights against the spacer, tape the bases down, and take the spacer out. The round tops are now 180 mm apart. Check with a ruler.
3. Lay the beam across with the same overhang at both ends, and slide the hanger to the middle, 100 mm from each end.
4. Stand the bridge on the beam with its ends level with the ends of the beam. Each foot is then right above a support, where the beam does not sink, so supports that give way are left out of the reading. Leave the bridge there for the whole test. It must not touch the hanger.
5. Hang a bag on the lower bar with a cord. Put a cushion under it and keep feet and hands clear.

## Measuring

1. Weigh the hanger, cord and bag together. That is the first weight. Rest the far end of the calipers on the bridge, upright and over the hole, and slide the depth rod down until it just touches the beam. Do this three times and write down the middle reading.
2. Add about 500 g at a time up to 2 kg. Wait 30 seconds after each and then read. Write down the total that hangs, not only what was added.
3. Take it off in the same steps and read again.
4. Stop if anything slips. If the last reading differs from the first by more than 0.1 mm, do the whole test again.

Readings that differ by 0.03 to 0.05 mm leave the stiffness uncertain by 1 to 3%. An error of 0.1 mm in the height of the beam changes it by almost 4%. A dial indicator that reads 0.01 mm is finer. Its stand must carry no weight, its tip goes through the hanger to the beam without the bridge, and the beam is also read right above a support, which may move 0.02 mm at 2 kg.

## A worked calculation

A beam of 20 × 8 mm has I = 20 × 8³ / 12 = 853.3 mm⁴. If 1000 g more moves the middle by 0.698 mm, the force is 9.81 N and

E = F × L³ / (48 × I × movement) = 9.81 × 180³ / (48 × 853.3 × 0.698) = 2001 MPa.

This is the stiffness of a solid beam that would bend as much. A printed beam with infill has less than its plastic has. `test/bench.test.ts` has the same sum with rounded readings.

## Twisting the same beam

Do this after the bending test. It gives the stiffness in a twist, which the page now guesses (`docs/PLAN.md`, F77).

1. Print two `arm.scad` and two `wedge.scad`, as they load, without supports. Colour the round marks black.
2. Slide both arms onto the beam with the marks facing the free end. Set one level with that end and leave 120 mm between the arms. Push a wedge in above the beam in each, from the side with the marks, until nothing wobbles.
3. Lay 40 mm of the other end near a corner of a table and clamp it with a scrap of wood in between. Measure the gap between the arms.
4. Put a phone on a stand about 50 cm in front, as high as the beam and pointing along it. All four marks must be in sight. Do not move it any more, and use the timer.
5. Weigh the cord and bag. Hang the bag from the notch at one end of the front arm, 100 mm from the middle, with a cushion under it.
6. Take a photo with the bag empty, with 500 g, with 1 kg, with 500 g and empty again. Wait 30 seconds each time. Do not go above 1 kg.

The twist is the angle of the line through the front marks less that of the line through the back marks, and what counts is how it changes from the first photo. For example, 500 g more is a moment of 0.5 × 9.81 × 0.1 = 0.49 N·m. The beam also sags, which moves the front arm but does not tilt it.

## Sagging for a week

Do this last, because the beam may stay a little bent. It shows how much more a print bends when the weight stays on (creep).

1. Let the beam rest without weight for a night after the other tests, and take the arms off. Then set it up as in the bending test, in a room that keeps about the same temperature, out of the sun and away from heating, and where nobody bumps into it. Leave 3 cm between the bag and the cushion. The bag must never touch it.
2. Read with the empty bag hanging.
3. Put about 2 kg in the bag in one go and start a timer. Weigh what you add.
4. Read after 1 minute, 10 minutes, 1 hour, 1 day, 3 days and 7 days. Leave the bridge in place, and set the closed calipers to zero before each visit. Write down the real time and the room temperature every time. A few hours early or late is fine from day 1.
5. Take the 2 kg off, leave the empty bag, and read after 1 minute, 1 hour and 1 day.

Start again if the bag touches the cushion or a support slides. The stress is about 4 MPa, taken as a solid beam, and 2 kg bends it about 1.6 mm at 1700 MPa.

The bend is a reading less the first one. The growth is the bend at that time divided by the bend after 1 minute. For example, with readings of 36.00 mm empty, 37.60 mm after 1 minute and 37.92 mm after 7 days, it is 1.92 / 1.60 = 1.20, so 20% more. If readings repeat within 0.03 mm, a growth under about 3% can't be told from none. One week says nothing certain about a year.

## Looking for the first damage

This is for later (`docs/PLAN.md`, Phase 21), and only with a fresh beam that is not needed for stiffness any more. Wear eye protection, keep the cushion under the weight, and agree on the largest weight before you start. Stop there even when nothing has happened.

1. Read the unloaded beam five times, lifting the hanger off and on between readings. The largest difference is `repeat_mm`.
2. Film the side of the beam. Hang a weight for 30 seconds, look for layers that open, take it off, wait 30 seconds, and read again.
3. Go on with a heavier weight. Stop at the first thing you see, or when the unloaded reading has moved by more than three times `repeat_mm`.
4. Fill in `damage-log.csv`, one line a weight. When nothing happened, say so: that is a result too.

`damageInterval` in `src/fea/bench.ts` gives the two forces that the first damage lies between. For example, a beam that was fine at 1500 g and stayed out of place after 2000 g started somewhere between 14.7 and 19.6 N. This is a number for that beam and not a strength of the plastic.
