// Cross-arm for the twist test, printed lying flat. Print two. The beam goes
// through the opening, and wedge.scad holds it down on the lower side.
difference() {
  linear_extrude(12) polygon([
    [-105, -6], [-19, -11], [19, -11], [105, -6],
    [105, 6], [19, 14], [-19, 14], [-105, 6],
  ]);
  // The beam, 20 x 8 mm, and above it 2.9 to 3.5 mm for the wedge. The middle of the beam is at 0, 0.
  translate([10.3, 0, 0]) rotate([0, -90, 0]) linear_extrude(20.6)
    polygon([[-1, -4], [13, -4], [13, 7.55], [-1, 6.85]]);
  // The cord hangs here, 100 mm from the middle.
  for (x = [-100, 100]) translate([x, 6.5, -1]) rotate([0, 0, 45]) cube([3.4, 3.4, 30], center = true);
  // Marks for the photo, 90 mm from the middle. Colour them black.
  for (x = [-90, 90]) translate([x, 0, 11]) cylinder(d = 6, h = 2);
}
