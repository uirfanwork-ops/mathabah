"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { notifyApproved, notifyProfile } from "@/lib/notify";
import { listAllStoredFiles, removeStoredFile, FILE_ROUTE_PREFIX } from "@/lib/resources/access";
import { readRegistration } from "@/lib/auth/registration";
import {
  sendApprovalRejection,
  sendApprovalWelcome,
  sendEnrollmentNotification,
  sendGradesUpdated,
  sendNewAssessment,
  sendNewResource,
  sendPaymentConfirmation,
} from "@/lib/resend";

// ─────────────────────────────────────────────────────────────────────────────
// helpers
// ─────────────────────────────────────────────────────────────────────────────
async function requireAdmin() {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Not authenticated");

  const { data: profile } = await supabase
    .from("profiles")
    .select("id, role, status")
    .eq("id", user.id)
    .single();

  if (!profile || profile.role !== "admin" || profile.status !== "approved") {
    throw new Error("Not authorized");
  }
  return { supabase, profile };
}

async function logAudit(
  actorId: string,
  action: string,
  entityType: string,
  entityId: string | null,
  metadata?: Record<string, unknown>,
) {
  const svc = createServiceRoleClient();
  await svc.from("audit_logs").insert({
    actor_id: actorId,
    action,
    entity_type: entityType,
    entity_id: entityId,
    metadata: metadata ?? null,
  });
}

async function notifyTeacherAssigned(teacherId: string, courseId: string) {
  try {
    const svc = createServiceRoleClient();
    const [{ data: t }, { data: c }] = await Promise.all([
      svc.from("teachers").select("profile_id").eq("id", teacherId).maybeSingle(),
      svc.from("courses").select("name, code").eq("id", courseId).maybeSingle(),
    ]);
    if (!t?.profile_id || !c) return;
    await notifyProfile(t.profile_id, {
      type: "assignment",
      title: `You were assigned to ${c.name}`,
      message: `You are now the teacher for ${c.code ? `${c.code} — ` : ""}${c.name}. You can manage assessments, grades, attendance and resources from your portal.`,
      link: `/teacher/my-courses/${courseId}`,
    });
  } catch (e) {
    console.warn("[notifyTeacherAssigned] failed", e);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Account approvals
// ─────────────────────────────────────────────────────────────────────────────
export async function approveAccount(formData: FormData) {
  const { profile: admin } = await requireAdmin();
  const targetId = String(formData.get("profile_id") ?? "");
  const role = String(formData.get("role") ?? "student") as
    | "admin"
    | "teacher"
    | "student";
  if (!targetId) throw new Error("Missing profile id");

  const svc = createServiceRoleClient();

  const { data: target, error: fetchError } = await svc
    .from("profiles")
    .select("id, full_name, email, role")
    .eq("id", targetId)
    .single();
  if (fetchError || !target) throw new Error("Profile not found");

  // The admin has vetted this person, so approval also confirms the email
  // address. Without this an approved user could still be blocked at login
  // with "Email not confirmed".
  const { error: confirmError } = await svc.auth.admin.updateUserById(
    targetId,
    { email_confirm: true },
  );
  if (confirmError) throw new Error(confirmError.message);

  // Update profile: approve + assign role
  const { error: updateError } = await svc
    .from("profiles")
    .update({
      status: "approved",
      role,
      approved_by: admin.id,
      approved_at: new Date().toISOString(),
    })
    .eq("id", targetId);
  if (updateError) throw updateError;

  // Create the role-specific row if it doesn't already exist. We throw on
  // error here rather than letting it fail silently — a missing students /
  // teachers row leaves the user invisible on /admin/students (because the
  // list pages join through those tables) and breaks every downstream
  // operation that expects to resolve a student_id / teacher_id.
  // Carry the answers from the registration form into the role record.
  const { data: authUser } = await svc.auth.admin.getUserById(targetId);
  const { details } = readRegistration(authUser?.user?.user_metadata);
  const pick = (obj: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(obj).filter(([, v]) => v));

  if (role === "student") {
    const { error: roleRowError } = await svc.from("students").upsert(
      {
        profile_id: targetId,
        ...pick({
          date_of_birth: details.date_of_birth,
          gender: details.gender,
          guardian_name: details.guardian_name,
          guardian_phone: details.guardian_phone,
        }),
      },
      { onConflict: "profile_id" },
    );
    if (roleRowError) throw roleRowError;
  } else if (role === "teacher") {
    const bio = [
      details.bio,
      details.subjects ? `Subjects: ${details.subjects}` : "",
      details.years_experience
        ? `Teaching experience: ${details.years_experience} years`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const { error: roleRowError } = await svc.from("teachers").upsert(
      {
        profile_id: targetId,
        ...pick({
          specialization: details.specialization,
          qualifications: details.qualifications,
          bio: bio || undefined,
        }),
      },
      { onConflict: "profile_id" },
    );
    if (roleRowError) throw roleRowError;
  }

  await logAudit(admin.id, "approve_account", "profile", targetId, { role });
  await notifyApproved(targetId, role);

  // Send welcome email — best effort
  try {
    await sendApprovalWelcome({
      to: target.email,
      fullName: target.full_name,
      role,
    });
  } catch (e) {
    console.warn("[approveAccount] welcome email failed", e);
  }

  revalidatePath("/admin/approvals");
  revalidatePath("/admin");
  revalidatePath("/admin/students");
  revalidatePath("/admin/teachers");
  revalidatePath("/admin/admins");
}

export async function rejectAccount(formData: FormData) {
  const { profile: admin } = await requireAdmin();
  const targetId = String(formData.get("profile_id") ?? "");
  const reason = String(formData.get("reason") ?? "").trim() || undefined;
  if (!targetId) throw new Error("Missing profile id");

  const svc = createServiceRoleClient();

  const { data: target } = await svc
    .from("profiles")
    .select("id, full_name, email")
    .eq("id", targetId)
    .single();
  if (!target) throw new Error("Profile not found");

  const { error } = await svc
    .from("profiles")
    .update({
      status: "rejected",
      approved_by: admin.id,
      approved_at: new Date().toISOString(),
    })
    .eq("id", targetId);
  if (error) throw error;

  await logAudit(admin.id, "reject_account", "profile", targetId, { reason });

  try {
    await sendApprovalRejection({
      to: target.email,
      fullName: target.full_name,
      reason,
    });
  } catch (e) {
    console.warn("[rejectAccount] rejection email failed", e);
  }

  revalidatePath("/admin/approvals");
  revalidatePath("/admin");
}

// ─────────────────────────────────────────────────────────────────────────────
// Create users (admin provisions student / teacher / admin accounts directly,
// bypassing the public register + approve flow)
// ─────────────────────────────────────────────────────────────────────────────
export async function createUser(formData: FormData) {
  const { profile: admin } = await requireAdmin();

  const role = String(formData.get("role") ?? "") as
    | "student"
    | "teacher"
    | "admin";
  if (!["student", "teacher", "admin"].includes(role)) {
    throw new Error("Invalid role");
  }

  // Common fields
  const email = String(formData.get("email") ?? "")
    .trim()
    .toLowerCase();
  const password = String(formData.get("password") ?? "");
  const fullName = String(formData.get("full_name") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  const address = String(formData.get("address") ?? "").trim();
  const city = String(formData.get("city") ?? "").trim();
  const country = String(formData.get("country") ?? "").trim();

  if (!email) throw new Error("Email is required.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Email is not valid.");
  }
  if (password.length < 8) {
    throw new Error("Password must be at least 8 characters.");
  }
  if (!fullName) throw new Error("Full name is required.");
  if (!phone) throw new Error("Phone number is required.");
  if (!address) throw new Error("Address is required.");

  const svc = createServiceRoleClient();

  // 1. Create the auth user with the password pre-set and the email already
  //    confirmed so they can log in immediately with no confirmation step.
  const { data: created, error: createErr } = await svc.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });
  if (createErr) throw new Error(createErr.message);
  const newUserId = created.user?.id;
  if (!newUserId) throw new Error("Failed to create user.");

  // 2. The handle_new_user trigger (see 0001_initial_schema.sql) auto-inserts
  //    a profiles row with role='student' / status='pending'. Update it to
  //    the real role / contact info the admin just entered.
  const { error: updErr } = await svc
    .from("profiles")
    .update({
      role,
      status: "approved",
      full_name: fullName,
      phone,
      address,
      city: city || null,
      country: country || null,
      approved_by: admin.id,
      approved_at: new Date().toISOString(),
    })
    .eq("id", newUserId);

  if (updErr) {
    // Roll back the auth user so we don't leave an orphan that can log in.
    await svc.auth.admin.deleteUser(newUserId);
    throw new Error(updErr.message);
  }

  // 3. Create the role-specific row so downstream list pages and joins work.
  if (role === "student") {
    const studentFields = [
      "student_number",
      "date_of_birth",
      "gender",
      "guardian_name",
      "guardian_phone",
      "guardian_email",
      "emergency_contact",
      "notes",
    ] as const;
    const studentInsert: Record<string, string | null> = {
      profile_id: newUserId,
    };
    for (const f of studentFields) {
      const v = String(formData.get(f) ?? "").trim();
      if (v !== "") studentInsert[f] = v;
    }
    const { error: sErr } = await svc.from("students").insert(studentInsert);
    if (sErr) {
      await svc.auth.admin.deleteUser(newUserId);
      throw new Error(sErr.message);
    }
  } else if (role === "teacher") {
    const teacherFields = [
      "employee_number",
      "bio",
      "specialization",
      "qualifications",
      "hire_date",
    ] as const;
    const teacherInsert: Record<string, string | null> = {
      profile_id: newUserId,
    };
    for (const f of teacherFields) {
      const v = String(formData.get(f) ?? "").trim();
      if (v !== "") teacherInsert[f] = v;
    }
    const { error: tErr } = await svc.from("teachers").insert(teacherInsert);
    if (tErr) {
      await svc.auth.admin.deleteUser(newUserId);
      throw new Error(tErr.message);
    }
  }

  await logAudit(admin.id, "create_user", "profile", newUserId, {
    role,
    email,
  });

  revalidatePath("/admin");
  revalidatePath("/admin/students");
  revalidatePath("/admin/teachers");
  revalidatePath("/admin/admins");
  revalidatePath("/admin/approvals");
}

// ─────────────────────────────────────────────────────────────────────────────
// Students
// ─────────────────────────────────────────────────────────────────────────────
export async function updateStudent(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const studentId = String(formData.get("student_id") ?? "");
  if (!studentId) throw new Error("Missing student id");

  // Student-specific columns that still live on public.students
  const studentFields = [
    "student_number",
    "date_of_birth",
    "gender",
    "guardian_name",
    "guardian_phone",
    "guardian_email",
    "emergency_contact",
    "notes",
  ] as const;

  const studentUpdate: Record<string, string | null> = {};
  for (const f of studentFields) {
    const v = String(formData.get(f) ?? "").trim();
    studentUpdate[f] = v === "" ? null : v;
  }

  const { error } = await supabase
    .from("students")
    .update(studentUpdate)
    .eq("id", studentId);
  if (error) throw error;

  // Contact fields (phone, address, city, country) live on profiles —
  // resolve the profile id from the students row and update it.
  const profileFields = ["phone", "address", "city", "country"] as const;
  const profileUpdate: Record<string, string | null> = {};
  let hasProfileUpdate = false;
  for (const f of profileFields) {
    if (formData.has(f)) {
      const v = String(formData.get(f) ?? "").trim();
      profileUpdate[f] = v === "" ? null : v;
      hasProfileUpdate = true;
    }
  }

  if (hasProfileUpdate) {
    const { data: studentRow } = await supabase
      .from("students")
      .select("profile_id")
      .eq("id", studentId)
      .single();

    if (studentRow?.profile_id) {
      const { error: profileErr } = await supabase
        .from("profiles")
        .update(profileUpdate)
        .eq("id", studentRow.profile_id);
      if (profileErr) throw profileErr;
    }
  }

  await logAudit(admin.id, "update_student", "student", studentId);
  {
    const { data: sRow } = await createServiceRoleClient()
      .from("students")
      .select("profile_id")
      .eq("id", studentId)
      .maybeSingle();
    if (sRow?.profile_id) {
      await notifyProfile(sRow.profile_id, {
        type: "account",
        title: "Your account details were updated",
        message:
          "An administrator updated your student record. Please review your profile to make sure everything is correct.",
        link: "/student/profile",
      });
    }
  }
  revalidatePath(`/admin/students/${studentId}`);
  revalidatePath("/admin/students");
}

export async function deleteStudent(formData: FormData) {
  const { profile: admin } = await requireAdmin();
  const studentId = String(formData.get("student_id") ?? "");
  if (!studentId) throw new Error("Missing student id");

  const svc = createServiceRoleClient();

  // Look up profile_id then cascade-delete the auth user as well
  const { data: student } = await svc
    .from("students")
    .select("profile_id")
    .eq("id", studentId)
    .single();

  await svc.from("students").delete().eq("id", studentId);
  if (student?.profile_id) {
    await svc.from("profiles").delete().eq("id", student.profile_id);
    // Remove the login as well so the address can be re-used and nothing lingers.
    const { error: authErr } = await svc.auth.admin.deleteUser(student.profile_id);
    if (authErr) console.warn("[deleteStudent] auth user removal failed", authErr);
  }

  await logAudit(admin.id, "delete_student", "student", studentId);
  revalidatePath("/admin/students");
}

// ─────────────────────────────────────────────────────────────────────────────
// Teachers
// ─────────────────────────────────────────────────────────────────────────────
export async function updateTeacher(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const teacherId = String(formData.get("teacher_id") ?? "");
  if (!teacherId) throw new Error("Missing teacher id");

  const fields = [
    "employee_number",
    "bio",
    "specialization",
    "qualifications",
    "hire_date",
  ] as const;

  const update: Record<string, string | null> = {};
  for (const f of fields) {
    const v = String(formData.get(f) ?? "").trim();
    update[f] = v === "" ? null : v;
  }

  const { error } = await supabase
    .from("teachers")
    .update(update)
    .eq("id", teacherId);
  if (error) throw error;

  await logAudit(admin.id, "update_teacher", "teacher", teacherId);
  {
    const { data: tRow } = await createServiceRoleClient()
      .from("teachers")
      .select("profile_id")
      .eq("id", teacherId)
      .maybeSingle();
    if (tRow?.profile_id) {
      await notifyProfile(tRow.profile_id, {
        type: "account",
        title: "Your account details were updated",
        message:
          "An administrator updated your teacher record. Please review your profile to make sure everything is correct.",
        link: "/teacher",
      });
    }
  }
  revalidatePath(`/admin/teachers/${teacherId}`);
  revalidatePath("/admin/teachers");
}

export async function deleteTeacher(formData: FormData) {
  const { profile: admin } = await requireAdmin();
  const teacherId = String(formData.get("teacher_id") ?? "");
  if (!teacherId) throw new Error("Missing teacher id");

  const svc = createServiceRoleClient();

  // Look up profile_id then cascade-delete the profile as well
  const { data: teacher } = await svc
    .from("teachers")
    .select("profile_id")
    .eq("id", teacherId)
    .single();

  await svc.from("teachers").delete().eq("id", teacherId);
  if (teacher?.profile_id) {
    await svc.from("profiles").delete().eq("id", teacher.profile_id);
    const { error: authErr } = await svc.auth.admin.deleteUser(teacher.profile_id);
    if (authErr) console.warn("[deleteTeacher] auth user removal failed", authErr);
  }

  await logAudit(admin.id, "delete_teacher", "teacher", teacherId);
  revalidatePath("/admin/teachers");
}

// ─────────────────────────────────────────────────────────────────────────────
// Programs
// ─────────────────────────────────────────────────────────────────────────────
export async function createProgram(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const name = String(formData.get("name") ?? "").trim();
  if (!name) throw new Error("Name is required");

  const { data, error } = await supabase
    .from("programs")
    .insert({
      name,
      code: String(formData.get("code") ?? "").trim() || null,
      description: String(formData.get("description") ?? "").trim() || null,
      duration_months:
        Number(formData.get("duration_months")) > 0
          ? Number(formData.get("duration_months"))
          : null,
    })
    .select("id")
    .single();
  if (error) throw error;

  await logAudit(admin.id, "create_program", "program", data?.id ?? null);
  revalidatePath("/admin/programs");
}

export async function updateProgram(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  if (!id) throw new Error("Missing program id");
  if (!name) throw new Error("Name is required");

  const { error } = await supabase
    .from("programs")
    .update({
      name,
      code: String(formData.get("code") ?? "").trim() || null,
      description: String(formData.get("description") ?? "").trim() || null,
      duration_months:
        Number(formData.get("duration_months")) > 0
          ? Number(formData.get("duration_months"))
          : null,
    })
    .eq("id", id);
  if (error) throw error;

  await logAudit(admin.id, "update_program", "program", id);
  revalidatePath("/admin/programs");
  revalidatePath(`/admin/programs/${id}`);
  redirect("/admin/programs");
}

export async function deleteProgram(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  if (!id) throw new Error("Missing program id");
  const { error } = await supabase.from("programs").delete().eq("id", id);
  if (error) throw error;
  await logAudit(admin.id, "delete_program", "program", id);
  revalidatePath("/admin/programs");
}

// ─────────────────────────────────────────────────────────────────────────────
// Courses
// ─────────────────────────────────────────────────────────────────────────────
export async function createCourse(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const name = String(formData.get("name") ?? "").trim();
  if (!name) throw new Error("Name is required");

  const programId = String(formData.get("program_id") ?? "") || null;
  const teacherId = String(formData.get("teacher_id") ?? "") || null;

  const { data, error } = await supabase
    .from("courses")
    .insert({
      name,
      code: String(formData.get("code") ?? "").trim() || null,
      description: String(formData.get("description") ?? "").trim() || null,
      schedule: String(formData.get("schedule") ?? "").trim() || null,
      capacity:
        Number(formData.get("capacity")) > 0
          ? Number(formData.get("capacity"))
          : null,
      start_date: String(formData.get("start_date") ?? "") || null,
      end_date: String(formData.get("end_date") ?? "") || null,
      program_id: programId,
      teacher_id: teacherId,
    })
    .select("id")
    .single();
  if (error) throw error;

  await logAudit(admin.id, "create_course", "course", data?.id ?? null, {
    teacher_id: teacherId,
  });
  if (teacherId && data?.id) await notifyTeacherAssigned(teacherId, data.id);
  revalidatePath("/admin/courses");
}

export async function updateCourse(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  if (!id) throw new Error("Missing course id");
  if (!name) throw new Error("Name is required");

  const programId = String(formData.get("program_id") ?? "") || null;
  const teacherId = String(formData.get("teacher_id") ?? "") || null;

  const { data: before } = await supabase
    .from("courses")
    .select("teacher_id")
    .eq("id", id)
    .maybeSingle();

  const { error } = await supabase
    .from("courses")
    .update({
      name,
      code: String(formData.get("code") ?? "").trim() || null,
      description: String(formData.get("description") ?? "").trim() || null,
      schedule: String(formData.get("schedule") ?? "").trim() || null,
      capacity:
        Number(formData.get("capacity")) > 0
          ? Number(formData.get("capacity"))
          : null,
      start_date: String(formData.get("start_date") ?? "") || null,
      end_date: String(formData.get("end_date") ?? "") || null,
      is_active: formData.get("is_active") === "on",
      program_id: programId,
      teacher_id: teacherId,
    })
    .eq("id", id);
  if (error) throw error;

  await logAudit(admin.id, "update_course", "course", id, {
    teacher_id: teacherId,
    previous_teacher_id: before?.teacher_id ?? null,
  });
  if (teacherId && teacherId !== before?.teacher_id) {
    await notifyTeacherAssigned(teacherId, id);
  }
  revalidatePath("/admin/courses");
  revalidatePath(`/admin/courses/${id}`);
  redirect(`/admin/courses/${id}`);
}

export async function deleteCourse(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  if (!id) throw new Error("Missing course id");
  const { error } = await supabase.from("courses").delete().eq("id", id);
  if (error) throw error;
  await logAudit(admin.id, "delete_course", "course", id);
  revalidatePath("/admin/courses");
}

// ─────────────────────────────────────────────────────────────────────────────
// Assessments + grades (admin)
// ─────────────────────────────────────────────────────────────────────────────
export async function adminCreateAssessment(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const courseId = String(formData.get("course_id") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const dueDate = String(formData.get("due_date") ?? "") || null;
  if (!courseId || !name) throw new Error("Missing fields");

  const { error } = await supabase.from("assessments").insert({
    course_id: courseId,
    name,
    category: String(formData.get("category") ?? "assignment").trim() || "assignment",
    description: String(formData.get("description") ?? "").trim() || null,
    max_score: Number(formData.get("max_score") ?? 100),
    weight: Number(formData.get("weight") ?? 1),
    due_date: dueDate,
  });
  if (error) throw error;

  await logAudit(admin.id, "create_assessment", "assessment", null, {
    course_id: courseId,
    name,
  });

  try {
    const svc = createServiceRoleClient();
    const [{ data: course }, { data: enrollments }] = await Promise.all([
      svc.from("courses").select("name").eq("id", courseId).single(),
      svc
        .from("enrollments")
        .select("students(profiles(email))")
        .eq("course_id", courseId)
        .eq("status", "active"),
    ]);
    const studentProfiles: { email: string; profile_id: string }[] = [];
    for (const e of enrollments ?? []) {
      const s = Array.isArray((e as any).students) ? (e as any).students[0] : (e as any).students;
      const p = Array.isArray(s?.profiles) ? s?.profiles[0] : s?.profiles;
      if (p?.email) studentProfiles.push({ email: p.email, profile_id: s?.profile_id ?? p?.id });
    }
    const emails = studentProfiles.map((sp) => sp.email);
    if (emails.length > 0 && course) {
      await sendNewAssessment({
        to: emails,
        courseName: course.name,
        assessmentName: name,
        dueDate,
      });
    }
    if (course) {
      const { data: enrolledStudents } = await svc
        .from("enrollments")
        .select("students(profile_id)")
        .eq("course_id", courseId)
        .eq("status", "active");
      const notifs = (enrolledStudents ?? [])
        .map((e: any) => {
          const s = Array.isArray(e.students) ? e.students[0] : e.students;
          return s?.profile_id;
        })
        .filter(Boolean)
        .map((uid: string) => ({
          user_id: uid,
          type: "assessment",
          title: `New assessment: ${name}`,
          body: `A new assessment "${name}" has been posted for ${course.name}.`,
          link: "/student/my-courses",
        }));
      if (notifs.length > 0) {
        await svc.from("notifications").insert(notifs);
      }
    }
  } catch (e) {
    console.warn("[adminCreateAssessment] email/notification failed", e);
  }

  revalidatePath(`/admin/courses/${courseId}`);
}

export async function adminRecordGrades(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const assessmentId = String(formData.get("assessment_id") ?? "");
  const courseId = String(formData.get("course_id") ?? "");
  if (!assessmentId || !courseId) throw new Error("Missing fields");

  const { data: enrollments, error: enrollErr } = await supabase
    .from("enrollments")
    .select("id")
    .eq("course_id", courseId);
  if (enrollErr) throw enrollErr;

  const rows: {
    enrollment_id: string;
    assessment_id: string;
    score: number | null;
    feedback: string | null;
    recorded_by: string;
  }[] = [];

  for (const e of enrollments ?? []) {
    const raw = formData.get(`score_${e.id}`);
    const feedback =
      String(formData.get(`feedback_${e.id}`) ?? "").trim() || null;
    if (raw === null || raw === "") continue;
    const score = Number(raw);
    if (Number.isNaN(score)) continue;
    rows.push({
      enrollment_id: e.id,
      assessment_id: assessmentId,
      score,
      feedback,
      recorded_by: admin.id,
    });
  }

  if (rows.length > 0) {
    const { error } = await supabase
      .from("grades")
      .upsert(rows, { onConflict: "enrollment_id,assessment_id" });
    if (error) throw error;
  }

  await logAudit(admin.id, "record_grades", "grade", null, {
    course_id: courseId,
    assessment_id: assessmentId,
    count: rows.length,
  });

  if (rows.length > 0) {
    try {
      const svc = createServiceRoleClient();
      const gradedEnrollmentIds = rows.map((r) => r.enrollment_id);
      const [{ data: assessment }, { data: course }, { data: enrollments }] =
        await Promise.all([
          svc.from("assessments").select("name").eq("id", assessmentId).single(),
          svc.from("courses").select("name").eq("id", courseId).single(),
          svc
            .from("enrollments")
            .select("id, students(profile_id, profiles(email, full_name))")
            .in("id", gradedEnrollmentIds),
        ]);
      const notifs: { user_id: string; type: string; title: string; body: string; link: string }[] = [];
      for (const e of enrollments ?? []) {
        const s = Array.isArray((e as any).students) ? (e as any).students[0] : (e as any).students;
        const p = Array.isArray(s?.profiles) ? s?.profiles[0] : s?.profiles;
        if (p?.email && assessment && course) {
          sendGradesUpdated({
            to: p.email,
            fullName: p.full_name,
            courseName: course.name,
            assessmentName: assessment.name,
          }).catch(() => {});
        }
        if (s?.profile_id && assessment && course) {
          notifs.push({
            user_id: s.profile_id,
            type: "grade",
            title: `Grade posted: ${assessment.name}`,
            body: `Your grade for "${assessment.name}" in ${course.name} has been posted.`,
            link: "/student/grades",
          });
        }
      }
      if (notifs.length > 0) {
        await svc.from("notifications").insert(notifs);
      }
    } catch (e) {
      console.warn("[adminRecordGrades] email/notification failed", e);
    }
  }

  revalidatePath(`/admin/courses/${courseId}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Course resources (admin)
// ─────────────────────────────────────────────────────────────────────────────
export async function adminAddCourseResource(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const courseId = String(formData.get("course_id") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const description =
    String(formData.get("description") ?? "").trim() || null;
  const fileUrl = String(formData.get("file_url") ?? "").trim() || null;
  const linkUrl = String(formData.get("link_url") ?? "").trim() || null;

  if (!courseId || !name) throw new Error("Course id and name are required");
  if (!fileUrl && !linkUrl) {
    throw new Error("Provide at least a file URL or a link URL");
  }
  const kind = formData.get("kind") === "syllabus" ? "syllabus" : "resource";
  const sessionId = String(formData.get("session_id") ?? "").trim() || null;
  if (sessionId) {
    const { data: sess } = await createServiceRoleClient()
      .from("course_sessions")
      .select("course_id")
      .eq("id", sessionId)
      .maybeSingle();
    if (!sess || sess.course_id !== courseId) throw new Error("Session not found in this course");
  }

  const { error } = await supabase.from("course_resources").insert({
    course_id: courseId,
    name,
    description,
    file_url: fileUrl,
    link_url: linkUrl,
    uploaded_by: admin.id,
    kind,
    session_id: sessionId,
  });
  if (error) throw error;

  await logAudit(admin.id, "add_course_resource", "course_resource", null, {
    course_id: courseId,
  });

  try {
    const svc = createServiceRoleClient();
    const [{ data: course }, { data: enrollments }] = await Promise.all([
      svc.from("courses").select("name").eq("id", courseId).single(),
      svc
        .from("enrollments")
        .select("students(profiles(email))")
        .eq("course_id", courseId)
        .eq("status", "active"),
    ]);
    const emails = (enrollments ?? [])
      .map((e: any) => {
        const s = Array.isArray(e.students) ? e.students[0] : e.students;
        const p = Array.isArray(s?.profiles) ? s?.profiles[0] : s?.profiles;
        return p?.email;
      })
      .filter(Boolean) as string[];
    if (emails.length > 0 && course) {
      await sendNewResource({ to: emails, courseName: course.name, resourceName: name });
    }
    if (course) {
      const { data: enrolledStudents } = await svc
        .from("enrollments")
        .select("students(profile_id)")
        .eq("course_id", courseId)
        .eq("status", "active");
      const notifs = (enrolledStudents ?? [])
        .map((e: any) => {
          const s = Array.isArray(e.students) ? e.students[0] : e.students;
          return s?.profile_id;
        })
        .filter(Boolean)
        .map((uid: string) => ({
          user_id: uid,
          type: "resource",
          title: `New resource: ${name}`,
          body: `A new resource "${name}" has been shared for ${course.name}.`,
          link: "/student/my-courses",
        }));
      if (notifs.length > 0) {
        await svc.from("notifications").insert(notifs);
      }
    }
  } catch (e) {
    console.warn("[adminAddCourseResource] email/notification failed", e);
  }

  revalidatePath(`/admin/courses/${courseId}`);
}

export async function adminDeleteCourseResource(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const courseId = String(formData.get("course_id") ?? "");
  if (!id || !courseId) throw new Error("Missing fields");

  const { data: existing } = await supabase
    .from("course_resources")
    .select("file_url")
    .eq("id", id)
    .maybeSingle();

  const { error } = await supabase
    .from("course_resources")
    .delete()
    .eq("id", id);
  if (error) throw error;
  await removeStoredFile(existing?.file_url);

  await logAudit(admin.id, "delete_course_resource", "course_resource", id);
  revalidatePath(`/admin/courses/${courseId}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Enrollments
// ─────────────────────────────────────────────────────────────────────────────
export async function createEnrollment(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const student_id = String(formData.get("student_id") ?? "");
  const course_id = String(formData.get("course_id") ?? "");
  if (!student_id || !course_id) throw new Error("Missing fields");

  const { error } = await supabase
    .from("enrollments")
    .insert({ student_id, course_id });
  if (error && !`${error.message}`.includes("duplicate")) throw error;

  await logAudit(admin.id, "create_enrollment", "enrollment", null, {
    student_id,
    course_id,
  });

  try {
    const svc = createServiceRoleClient();
    const [{ data: student }, { data: course }] = await Promise.all([
      svc.from("students").select("profiles(email, full_name)").eq("id", student_id).single(),
      svc.from("courses").select("name, code").eq("id", course_id).single(),
    ]);
    const profile = Array.isArray(student?.profiles) ? student?.profiles[0] : student?.profiles;
    if (profile?.email && course) {
      await sendEnrollmentNotification({
        to: profile.email,
        fullName: profile.full_name,
        courseName: course.name,
        courseCode: course.code,
      });
    }
    const { data: studentRow } = await svc
      .from("students")
      .select("profile_id")
      .eq("id", student_id)
      .single();
    if (studentRow?.profile_id && course) {
      await svc.from("notifications").insert({
        user_id: studentRow.profile_id,
        type: "enrollment",
        title: `Enrolled in ${course.name}`,
        body: `You have been enrolled in ${course.code ? `${course.code} — ` : ""}${course.name}.`,
        link: "/student/my-courses",
      });
    }
  } catch (e) {
    console.warn("[createEnrollment] email/notification failed", e);
  }

  revalidatePath(`/admin/students/${student_id}`);
  revalidatePath(`/admin/courses/${course_id}`);
}

export async function deleteEnrollment(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const id = String(formData.get("id") ?? "");
  const student_id = String(formData.get("student_id") ?? "");
  if (!id) throw new Error("Missing enrollment id");
  const svcDel = createServiceRoleClient();
  const { data: enr } = await svcDel
    .from("enrollments")
    .select("student_id, course_id, students(profile_id), courses(name)")
    .eq("id", id)
    .maybeSingle();

  const { error } = await supabase.from("enrollments").delete().eq("id", id);
  if (error) throw error;
  await logAudit(admin.id, "delete_enrollment", "enrollment", id, {
    student_id: enr?.student_id ?? student_id,
    course_id: enr?.course_id ?? null,
  });
  {
    const st: any = Array.isArray((enr as any)?.students)
      ? (enr as any).students[0]
      : (enr as any)?.students;
    const co: any = Array.isArray((enr as any)?.courses)
      ? (enr as any).courses[0]
      : (enr as any)?.courses;
    if (st?.profile_id) {
      await notifyProfile(st.profile_id, {
        type: "enrollment",
        title: `Removed from ${co?.name ?? "a course"}`,
        message: `You are no longer enrolled in ${co?.name ?? "a course"}. Contact the administration office if this is unexpected.`,
        link: "/student/my-courses",
      });
    }
  }
  if (student_id) revalidatePath(`/admin/students/${student_id}`);
  revalidatePath("/admin/courses");
}

// ─────────────────────────────────────────────────────────────────────────────
// Payments
// ─────────────────────────────────────────────────────────────────────────────
export async function recordPayment(formData: FormData) {
  const { profile: admin, supabase } = await requireAdmin();
  const student_id = String(formData.get("student_id") ?? "");
  const amount = Number(formData.get("amount") ?? 0);
  if (!student_id || amount <= 0) throw new Error("Invalid payment");

  const insert = {
    student_id,
    amount,
    currency: String(formData.get("currency") ?? "USD"),
    payment_date:
      String(formData.get("payment_date") ?? "") ||
      new Date().toISOString().slice(0, 10),
    method:
      (String(formData.get("method") ?? "bank_transfer") as
        | "cash"
        | "bank_transfer"
        | "card"
        | "cheque"
        | "other"),
    reference: String(formData.get("reference") ?? "").trim() || null,
    notes: String(formData.get("notes") ?? "").trim() || null,
    recorded_by: admin.id,
  };

  const { data: row, error } = await supabase
    .from("payments")
    .insert(insert)
    .select("id, amount, currency, payment_date, reference")
    .single();
  if (error) throw error;

  await logAudit(admin.id, "record_payment", "payment", row?.id ?? null, {
    student_id,
    amount,
  });

  // Send confirmation to student — best effort
  try {
    const svc = createServiceRoleClient();
    const { data: payRow } = await svc
      .from("students")
      .select("profile_id")
      .eq("id", student_id)
      .maybeSingle();
    if (payRow?.profile_id) {
      await svc.from("notifications").insert({
        user_id: payRow.profile_id,
        type: "payment",
        title: "Payment recorded",
        body: `We recorded your payment of ${insert.currency} ${amount.toFixed(2)}.`,
        link: "/student/payments",
      });
    }
    const { data: studentRow } = await svc
      .from("students")
      .select("profile_id, profiles!inner(full_name, email)")
      .eq("id", student_id)
      .single();
    const profile = (studentRow as any)?.profiles;
    if (profile?.email) {
      await sendPaymentConfirmation({
        to: profile.email,
        fullName: profile.full_name,
        amount: `${insert.currency} ${amount.toFixed(2)}`,
        reference: insert.reference ?? undefined,
        date: insert.payment_date,
      });
    }
  } catch (e) {
    console.warn("[recordPayment] confirmation email failed", e);
  }

  revalidatePath("/admin/payments");
  revalidatePath(`/admin/students/${student_id}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Unified account editor (any role): profile details, role and status
// ─────────────────────────────────────────────────────────────────────────────
export async function adminUpdateUser(formData: FormData) {
  const { profile: admin } = await requireAdmin();
  const profileId = String(formData.get("profile_id") ?? "");
  if (!profileId) throw new Error("Missing profile id");

  const fullName = String(formData.get("full_name") ?? "").trim();
  if (!fullName) throw new Error("Full name is required");

  const role = String(formData.get("role") ?? "") as
    | "admin"
    | "teacher"
    | "student";
  const status = String(formData.get("status") ?? "") as
    | "pending"
    | "approved"
    | "rejected"
    | "suspended";
  if (!["admin", "teacher", "student"].includes(role)) {
    throw new Error("Invalid role");
  }
  if (!["pending", "approved", "rejected", "suspended"].includes(status)) {
    throw new Error("Invalid status");
  }

  const svc = createServiceRoleClient();
  const { data: before } = await svc
    .from("profiles")
    .select("id, full_name, email, role, status")
    .eq("id", profileId)
    .single();
  if (!before) throw new Error("Profile not found");

  const roleChanged = before.role !== role;
  const statusChanged = before.status !== status;

  // Lock-out protection: an admin can't demote/suspend themselves, and the
  // last approved admin can never be removed.
  if (before.role === "admin" && before.status === "approved") {
    if (profileId === admin.id && (roleChanged || statusChanged)) {
      throw new Error(
        "You can't change your own role or status. Ask another admin to do it.",
      );
    }
    if (roleChanged || statusChanged) {
      const { count } = await svc
        .from("profiles")
        .select("id", { count: "exact", head: true })
        .eq("role", "admin")
        .eq("status", "approved")
        .neq("id", profileId);
      if ((count ?? 0) < 1) {
        throw new Error("At least one approved admin must remain.");
      }
    }
  }

  const nullable = (k: string) => {
    const v = String(formData.get(k) ?? "").trim();
    return v === "" ? null : v;
  };

  const update: Record<string, unknown> = {
    full_name: fullName,
    phone: nullable("phone"),
    address: nullable("address"),
    city: nullable("city"),
    country: nullable("country"),
    role,
    status,
  };
  if (statusChanged && status === "approved") {
    update.approved_by = admin.id;
    update.approved_at = new Date().toISOString();
  }

  const { error } = await svc.from("profiles").update(update).eq("id", profileId);
  if (error) throw new Error(error.message);

  // Make sure the role-specific row exists so lists/joins keep working.
  if (role === "student") {
    const { error: e } = await svc
      .from("students")
      .upsert({ profile_id: profileId }, { onConflict: "profile_id" });
    if (e) throw new Error(e.message);
  } else if (role === "teacher") {
    const { error: e } = await svc
      .from("teachers")
      .upsert({ profile_id: profileId }, { onConflict: "profile_id" });
    if (e) throw new Error(e.message);
  }

  // Approving someone by any route also verifies their email, so they can sign in.
  if (statusChanged && status === "approved") {
    await svc.auth.admin.updateUserById(profileId, { email_confirm: true });
  }

  await logAudit(admin.id, "update_user", "profile", profileId, {
    before: {
      full_name: before.full_name,
      role: before.role,
      status: before.status,
    },
    after: { full_name: fullName, role, status },
  });

  if (statusChanged && status === "approved") {
    try {
      await sendApprovalWelcome({ to: before.email, fullName, role });
    } catch (e) {
      console.warn("[adminUpdateUser] welcome email failed", e);
    }
    await notifyApproved(profileId, role);
  } else if (roleChanged || statusChanged) {
    const bits: string[] = [];
    if (roleChanged) bits.push(`your role is now ${role}`);
    if (statusChanged) bits.push(`your account status is now ${status}`);
    await notifyProfile(profileId, {
      type: "account",
      title: "Your account was updated",
      message: `An administrator updated your account: ${bits.join(" and ")}.`,
      link: "/dashboard",
    });
  } else {
    await notifyProfile(profileId, {
      type: "account",
      title: "Your account details were updated",
      message: "An administrator updated your profile details.",
      link: "/dashboard",
    });
  }

  revalidatePath(`/admin/users/${profileId}`);
  revalidatePath("/admin");
  revalidatePath("/admin/students");
  revalidatePath("/admin/teachers");
  revalidatePath("/admin/admins");
  revalidatePath("/admin/approvals");
}

// ─────────────────────────────────────────────────────────────────────────────
// Maintenance: purge leftovers from earlier deletions
// ─────────────────────────────────────────────────────────────────────────────
export async function purgeOrphans() {
  const { profile: admin } = await requireAdmin();
  const svc = createServiceRoleClient();

  // 1. Logins that no longer have a profile.
  const { data: profileRows } = await svc.from("profiles").select("id");
  const profileIds = new Set((profileRows ?? []).map((p: { id: string }) => p.id));
  let logins = 0;
  for (let page = 1; page < 50; page++) {
    const { data, error } = await svc.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(error.message);
    for (const u of data.users) {
      if (!profileIds.has(u.id)) {
        const { error: delErr } = await svc.auth.admin.deleteUser(u.id);
        if (!delErr) logins++;
      }
    }
    if (data.users.length < 1000) break;
  }

  // 2. Stored files no resource row points to.
  const { data: resources } = await svc
    .from("course_resources")
    .select("file_url")
    .like("file_url", `${FILE_ROUTE_PREFIX}%`);
  const referenced = new Set(
    (resources ?? []).map((r: { file_url: string }) => r.file_url.slice(FILE_ROUTE_PREFIX.length)),
  );
  const stored = await listAllStoredFiles();
  const orphanFiles = stored.filter((p) => !referenced.has(p));
  let files = 0;
  if (orphanFiles.length > 0) {
    const { data: removed } = await svc.storage.from("course-resources").remove(orphanFiles);
    files = removed?.length ?? 0;
  }

  // 3. "New registration" alerts for people who no longer have an account.
  const { data: alertsRows } = await svc
    .from("notifications")
    .select("id, title")
    .eq("type", "registration");
  const { data: names } = await svc.from("profiles").select("full_name");
  const nameSet = new Set((names ?? []).map((n: { full_name: string }) => n.full_name));
  const stale = (alertsRows ?? [])
    .filter((n: { title: string }) => {
      const who = n.title.replace(/^New registration:\s*/, "");
      return !nameSet.has(who);
    })
    .map((n: { id: string }) => n.id);
  let alerts = 0;
  if (stale.length > 0) {
    const { error } = await svc.from("notifications").delete().in("id", stale);
    if (!error) alerts = stale.length;
  }

  await logAudit(admin.id, "purge_orphans", "system", null, { logins, files, alerts });
  revalidatePath("/admin/settings");
  return { logins, files, alerts };
}
