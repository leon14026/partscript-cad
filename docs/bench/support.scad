// Support, print two. The beam lies across the round top.
union() {
  cube([40, 50, 6]);
  translate([14, 10, 0]) cube([12, 30, 34]);
  translate([20, 10, 34]) rotate([-90, 0, 0]) cylinder(d = 12, h = 30);
}
