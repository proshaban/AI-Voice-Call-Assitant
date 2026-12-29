import "dotenv/config";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import type { Permission } from "../src/lib/permissions.js";

/**
 * Something to start with: placeholder doctors and two roles. Only fills what
 * is empty, so running it again changes nothing. Replace the doctors with the
 * clinic's own before real patients call.
 */

const ROLES: Record<string, Permission[]> = {
  Manager: [
    "dashboard.view", "clients.view", "clients.create", "clients.update", "patients.view", "patients.view_all", "patients.create",
    "patients.update", "patients.assign", "doctors.view", "doctors.manage", "calls.view", "calls.make", "calls.recording",
    "team.view", "roles.view", "settings.view",
  ],
  "Team member": [
    "dashboard.view", "clients.view", "clients.create", "patients.view", "patients.create", "patients.update", "doctors.view",
    "calls.view", "calls.make", "calls.recording",
  ],
};

const MON_WED_FRI = [1, 3, 5];
const TUE_THU_SAT = [2, 4, 6];
const DOCTORS: [name: string, speciality: string, days: number[]][] = [
  ["Dr. Rajesh Malhotra", "Cardiology", MON_WED_FRI],
  ["Dr. Anjali Deshpande", "Cardiology", TUE_THU_SAT],
  ["Dr. Sanjay Kulkarni", "General Physician", MON_WED_FRI],
  ["Dr. Priya Nair", "General Physician", TUE_THU_SAT],
  ["Dr. Vikram Rathore", "Orthopedics", MON_WED_FRI],
  ["Dr. Meera Iyer", "Orthopedics", TUE_THU_SAT],
  ["Dr. Sunita Reddy", "Gynecology", MON_WED_FRI],
  ["Dr. Kavita Joshi", "Gynecology", TUE_THU_SAT],
  ["Dr. Neha Bhatt", "Obstetrics (pregnancy, delivery)", MON_WED_FRI],
  ["Dr. Ritu Chawla", "Obstetrics (pregnancy, delivery)", TUE_THU_SAT],
];

if (await prisma.role.count({ where: { isSystem: false } })) {
  console.log("Roles exist already: left as they are");
} else {
  await prisma.role.createMany({ data: Object.entries(ROLES).map(([name, permissions]) => ({ name, permissions })) });
  console.log(`Added the roles ${Object.keys(ROLES).join(", ")}`);
}

if (await prisma.doctor.count()) {
  console.log("Doctors exist already: left as they are");
} else {
  const doctors = DOCTORS.map(([name, speciality, days]) => ({ id: randomUUID(), name, speciality, days }));
  await prisma.$transaction([
    prisma.doctor.createMany({ data: doctors.map(({ days, ...d }) => ({ ...d, designation: "Senior Doctor" })) }),
    prisma.doctorTiming.createMany({
      data: doctors.flatMap((d) => d.days.map((weekday) => ({ doctorId: d.id, weekday, start: "10:00", end: "20:00" }))),
    }),
  ]);
  console.log(`Added ${DOCTORS.length} placeholder doctors`);
}
await prisma.$disconnect();
