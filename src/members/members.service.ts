import { randomUUID } from 'node:crypto';
import { Actor, IamService } from '../auth/iam.service';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Pool } from 'pg';
import {
  bodyObject,
  boolean,
  choice,
  id,
  ids,
  integer,
  optionalText,
  requiredText,
  transaction,
  Data,
} from '../common/admin-data';
import { PG_POOL } from '../shared/connections/database.module';

@Injectable()
export class MembersService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly iam?: IamService,
  ) {}

  async findPublic(rawLimit?: string, rawOffset?: string) {
    const limit = this.parseLimit(rawLimit);
    const offset = Number(rawOffset ?? 0);
    if (!Number.isInteger(offset) || offset < 0 || offset > 2147483647) {
      throw new BadRequestException('offset debe ser un entero no negativo válido');
    }
    const { rows } = await this.pool.query(
      `
        SELECT
          m.id,
          m.nombre,
          m.carrera,
          m.anio_ingreso_carrera,
          m.foto_publica,
          COALESCE((
            SELECT json_agg(r.nombre ORDER BY r.nombre)
            FROM public.miembro_roles mr
            JOIN public.roles_club r ON r.id = mr.rol_id
            WHERE mr.miembro_id = m.id
              AND mr.estado = 'activo'
              AND r.estado = 'activo'
          ), '[]'::json) AS roles,
          COALESCE((
            SELECT json_agg(json_build_object('nombre', r.nombre, 'estado', mr.estado,
              'fecha_inicio', mr.asignado_en, 'fecha_fin', mr.finalizado_en) ORDER BY mr.asignado_en DESC)
            FROM public.miembro_roles mr JOIN public.roles_club r ON r.id = mr.rol_id
            WHERE mr.miembro_id = m.id AND r.estado = 'activo'
          ), '[]'::json) AS historial_roles,
          COALESCE((
            SELECT json_agg(json_build_object('id', p.id, 'nombre', p.nombre, 'estado', p.estado,
              'funcion', pm.funcion, 'fecha_inicio', pm.fecha_inicio, 'fecha_fin', pm.fecha_fin) ORDER BY p.nombre, p.id)
            FROM public.proyecto_miembros pm JOIN public.proyectos p ON p.id = pm.proyecto_id
            WHERE pm.miembro_id = m.id AND p.publicado
          ), '[]'::json) AS proyectos,
          COALESCE((
            SELECT json_agg(e.nombre ORDER BY e.nombre)
            FROM public.miembro_especialidades me
            JOIN public.especialidades e ON e.id = me.especialidad_id
            WHERE me.miembro_id = m.id
              AND e.estado = 'activo'
          ), '[]'::json) AS especialidades
        FROM public.miembros m
        WHERE m.estado = 'activo'
          AND m.perfil_publico = true
        ORDER BY m.nombre, m.id
        LIMIT $1 OFFSET $2;
      `,
      [limit, offset],
    );

    return { data: rows };
  }

  async findAdmin(memberId?: string) {
    const { rows } = await this.pool.query(
      `
      SELECT m.id, m.nombre, m.correo_institucional, m.carrera, m.anio_ingreso_carrera,
        m.estado, m.perfil_publico, m.foto_publica, m.rafael_access_level,
        (m.iam_subject IS NOT NULL) AS iam_linked,
        CASE WHEN m.rafael_access_level='miembro' AND EXISTS (
          SELECT 1 FROM public.miembro_roles mr JOIN public.roles_club r ON r.id=mr.rol_id
          WHERE mr.miembro_id=m.id AND mr.estado='activo' AND lower(btrim(r.nombre))='titulado'
        ) THEN 'titulado' ELSE m.rafael_access_level END AS member_type,
        COALESCE((SELECT json_agg(r.nombre ORDER BY r.nombre) FROM public.miembro_roles mr
          JOIN public.roles_club r ON r.id = mr.rol_id WHERE mr.miembro_id = m.id AND mr.estado = 'activo'), '[]') AS roles,
        COALESCE((SELECT json_agg(mr.rol_id::text ORDER BY mr.rol_id) FROM public.miembro_roles mr
          WHERE mr.miembro_id = m.id AND mr.estado = 'activo'), '[]') AS role_ids,
        COALESCE((SELECT json_agg(e.nombre ORDER BY e.nombre) FROM public.miembro_especialidades me
          JOIN public.especialidades e ON e.id = me.especialidad_id WHERE me.miembro_id = m.id), '[]') AS especialidades,
        COALESCE((SELECT json_agg(me.especialidad_id::text ORDER BY me.especialidad_id) FROM public.miembro_especialidades me
          WHERE me.miembro_id = m.id), '[]') AS specialty_ids
      FROM public.miembros m WHERE ($1::bigint IS NULL OR m.id=$1) ORDER BY m.nombre, m.id`,
      [memberId ?? null],
    );
    return { data: rows };
  }

  create(body: unknown, actor?: Actor) {
    return this.save(body, undefined, actor?.memberId, actor);
  }
  update(memberId: string, body: unknown, actorId?: string, actor?: Actor) {
    return this.save(body, id(memberId), actorId, actor);
  }

  private save(
    raw: unknown,
    memberId?: string,
    actorId?: string,
    actor?: Actor,
  ) {
    const fields = [
      'nombre',
      'correoInstitucional',
      'carrera',
      'anioIngresoCarrera',
      'estado',
      'perfilPublico',
      'fotoPublica',
      'roleIds',
      'specialtyIds',
      'accessLevel',
      'memberType',
    ];
    const body = bodyObject(raw, fields, !!memberId);
    if (
      body.memberType !== undefined &&
      (body.accessLevel !== undefined || body.roleIds !== undefined)
    )
      throw new BadRequestException(
        'Envía solo memberType para seleccionar el tipo de miembro',
      );
    const memberType =
      body.memberType === undefined
        ? undefined
        : choice(['trainee', 'miembro', 'titulado', 'representante'])(
            body.memberType,
            'memberType',
          );
    if (memberType !== undefined)
      body.accessLevel = memberType === 'titulado' ? 'miembro' : memberType;
    return transaction(this.pool, async (client) => {
      let previous: Data = {
        estado: 'activo',
        perfilPublico: false,
        fotoPublica: false,
        correoInstitucional: null,
        anioIngresoCarrera: null,
        accessLevel: null,
      };
      if (memberId) {
        const result = await client.query(
          `SELECT iam_subject, nombre, correo_institucional AS "correoInstitucional", carrera, rafael_access_level AS "accessLevel",
          anio_ingreso_carrera AS "anioIngresoCarrera", estado, perfil_publico AS "perfilPublico", foto_publica AS "fotoPublica"
          FROM public.miembros WHERE id = $1 FOR UPDATE`,
          [memberId],
        );
        if (!result.rows.length)
          throw new NotFoundException('Miembro no encontrado');
        previous = result.rows[0];
      }
      const nextLevel =
        body.accessLevel === undefined
          ? (previous.accessLevel ?? null)
          : body.accessLevel === null
            ? null
            : choice(['trainee', 'miembro', 'representante'])(
                body.accessLevel,
                'accessLevel',
              );
      const changeLevel = nextLevel !== (previous.accessLevel ?? null);
      if (body.accessLevel !== undefined) {
        if (!actor || !this.iam)
          throw new ForbiddenException('PERMISSION_REQUIRED');
        this.iam.require(actor, 'access_levels.manage');
        if (changeLevel || memberType !== undefined) {
          const fresh = await this.iam.validate(actor.token);
          this.iam.require(fresh, 'members.manage', 'access_levels.manage');
          if (
            fresh.userId !== actor.userId ||
            fresh.memberId !== actor.memberId
          )
            throw new ForbiddenException('IDENTITY_CHANGED');
          if (
            (nextLevel === 'representante' ||
              previous.accessLevel === 'representante') &&
            !fresh.isAdministrator
          )
            throw new ForbiddenException('ADMINISTRATOR_REQUIRED');
        }
      }
      const data = { ...previous, ...body };
      if (memberType !== undefined) {
        const names =
          memberType === 'miembro'
            ? ['miembro', 'miembro activo']
            : [memberType];
        const target = await client.query(
          `SELECT id::text FROM public.roles_club WHERE lower(btrim(nombre))=ANY($1::text[]) AND estado='activo' FOR SHARE`,
          [names],
        );
        if (target.rows.length !== 1)
          throw new BadRequestException(
            'El tipo debe tener un único rol activo correspondiente en el catálogo del club',
          );
        const otherRoles = memberId
          ? await client.query(
              `SELECT mr.rol_id::text AS id FROM public.miembro_roles mr JOIN public.roles_club r ON r.id=mr.rol_id
           WHERE mr.miembro_id=$1 AND mr.estado='activo'
           AND lower(btrim(r.nombre)) NOT IN ('trainee','miembro','miembro activo','titulado','representante')`,
              [memberId],
            )
          : { rows: [] };
        body.roleIds = [
          ...otherRoles.rows.map((row) => row.id),
          target.rows[0].id,
        ];
      }
      const nombre = requiredText(data.nombre, 'nombre');
      const carrera = requiredText(data.carrera, 'carrera');
      const email =
        optionalText(
          data.correoInstitucional,
          'correoInstitucional',
        )?.toLowerCase() ?? null;
      if (email && !/^[^\s@]+@utem\.cl$/.test(email))
        throw new BadRequestException('El correo debe pertenecer a @utem.cl');
      const year =
        data.anioIngresoCarrera == null
          ? null
          : integer(data.anioIngresoCarrera, 'anioIngresoCarrera');
      if (year !== null && (year < 1900 || year > 2100))
        throw new BadRequestException('Año de ingreso inválido');
      const estado = choice(['activo', 'inactivo'])(data.estado, 'estado');
      if (memberId && previous.iam_subject && estado !== previous.estado) {
        if (memberId === actorId && estado === 'inactivo')
          throw new BadRequestException(
            'No puedes desactivar tu propia cuenta',
          );
        if (estado === 'activo') {
          const pending = await client.query(
            'SELECT id FROM public.iam_access_outbox WHERE miembro_id=$1 AND processed_at IS NULL LIMIT 1',
            [memberId],
          );
          if (pending.rows.length)
            throw new BadRequestException(
              'La suspensión IAM sigue pendiente; vuelve a intentar después',
            );
        } else
          await client.query(
            'INSERT INTO public.iam_access_outbox(id,miembro_id,iam_user_id,application_code) VALUES($1,$2,$3,$4)',
            [
              randomUUID(),
              memberId,
              previous.iam_subject,
              process.env.IAM_APPLICATION_CODE || 'rafael',
            ],
          );
      }
      const profile = boolean(data.perfilPublico, 'perfilPublico');
      const photo = boolean(data.fotoPublica, 'fotoPublica');
      if (photo && !profile)
        throw new BadRequestException(
          'La foto pública requiere un perfil público',
        );
      const values = [nombre, email, carrera, year, estado, profile, photo];
      if (memberId)
        await client.query(
          `UPDATE public.miembros SET nombre=$1, correo_institucional=$2, carrera=$3, anio_ingreso_carrera=$4, estado=$5, perfil_publico=$6, foto_publica=$7 WHERE id=$8`,
          [...values, memberId],
        );
      else {
        const result = await client.query(
          `INSERT INTO public.miembros (nombre, correo_institucional, carrera, anio_ingreso_carrera, estado, perfil_publico, foto_publica) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          values,
        );
        memberId = String(result.rows[0].id);
      }
      if (changeLevel) {
        await client.query(
          'UPDATE public.miembros SET rafael_access_level=$1 WHERE id=$2',
          [nextLevel, memberId],
        );
        await client.query(
          `INSERT INTO public.rafael_access_level_audit(member_id,actor_iam_subject,previous_level,next_level)
           VALUES($1,$2,$3,$4)`,
          [memberId, actor!.userId, previous.accessLevel ?? null, nextLevel],
        );
      }
      if (body.roleIds !== undefined) {
        const roleIds = ids(body.roleIds, 'roleIds');
        const existing = await client.query(
          `SELECT rol_id::text AS id FROM public.miembro_roles WHERE miembro_id=$1 AND estado='activo'`,
          [memberId],
        );
        const old = new Set(existing.rows.map((row) => String(row.id)));
        for (const roleId of roleIds.filter((value) => !old.has(value))) {
          const role = await client.query(
            `SELECT id FROM public.roles_club WHERE id=$1 AND estado='activo' FOR SHARE`,
            [roleId],
          );
          if (!role.rows.length)
            throw new BadRequestException(
              'Solo puedes asignar roles activos existentes',
            );
          await client.query(
            `INSERT INTO public.miembro_roles (miembro_id, rol_id) VALUES ($1,$2)`,
            [memberId, roleId],
          );
        }
        await client.query(
          `UPDATE public.miembro_roles SET estado='inactivo', finalizado_en=clock_timestamp() WHERE miembro_id=$1 AND estado='activo' AND NOT (rol_id=ANY($2::bigint[]))`,
          [memberId, roleIds],
        );
      }
      if (body.specialtyIds !== undefined) {
        const specialtyIds = ids(body.specialtyIds, 'specialtyIds');
        const existing = await client.query(
          `SELECT especialidad_id::text AS id FROM public.miembro_especialidades WHERE miembro_id=$1`,
          [memberId],
        );
        const old = new Set(existing.rows.map((row) => String(row.id)));
        for (const specialtyId of specialtyIds.filter(
          (value) => !old.has(value),
        )) {
          const specialty = await client.query(
            `SELECT id FROM public.especialidades WHERE id=$1 AND estado='activo' FOR SHARE`,
            [specialtyId],
          );
          if (!specialty.rows.length)
            throw new BadRequestException(
              'Solo puedes asignar especialidades activas existentes',
            );
          await client.query(
            `INSERT INTO public.miembro_especialidades (miembro_id, especialidad_id) VALUES ($1,$2)`,
            [memberId, specialtyId],
          );
        }
        await client.query(
          `DELETE FROM public.miembro_especialidades WHERE miembro_id=$1 AND NOT (especialidad_id=ANY($2::bigint[]))`,
          [memberId, specialtyIds],
        );
      }
      return { id: memberId };
    });
  }

  private parseLimit(rawLimit?: string): number {
    if (rawLimit === undefined) return 4;
    const limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException('limit debe ser un entero entre 1 y 100');
    }
    return limit;
  }
}
