// Bridge for calipers, printed lying on its side. Its feet stand on the beam
// right above the two supports, 180 mm apart, so it does not move when the beam bends.
// The end of the calipers rests on top, and the depth rod reaches down to the beam.
difference() {
  union() {
    translate([0, 20, 0]) cube([200, 16, 20]);
    for (x = [10, 190]) {
      translate([x - 5, 5, 0]) cube([10, 16, 20]);
      translate([x, 5, 0]) cylinder(r = 5, h = 20);
    }
  }
  // The depth rod goes through here, and on through the hole in the hanger.
  translate([100, 10, 10]) rotate([-90, 0, 0]) cylinder(d = 8, h = 40);
}
