// Hanger, printed lying on its side. It goes round the beam, presses on its
// top through a 3 mm wide edge, and carries the bag on the bar at the bottom.
difference() {
  cube([44, 70, 14]);
  // The opening: 28 wide for a 20 mm beam.
  translate([8, 10, -1]) cube([28, 46, 16]);
  // Leave a 3 mm edge in the middle of the top bar.
  translate([8, 56, 0]) rotate([90, 0, 90]) linear_extrude(28) polygon([[-0.01, -0.01], [5.5, -0.01], [-0.01, 5.5]]);
  translate([8, 56, 14]) rotate([90, 0, 90]) linear_extrude(28) polygon([[-0.01, 0.01], [5.5, 0.01], [-0.01, -5.5]]);
  // The depth rod of the calipers, or the tip of a dial indicator, goes through here to the beam.
  translate([22, 50, 7]) rotate([-90, 0, 0]) cylinder(d = 8, h = 30);
}
