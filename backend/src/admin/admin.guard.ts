import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { verifyInitData } from '../couriers/telegram-init-data';
import { StaffRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ADMIN_ROLES_KEY, AdminActorValue } from './admin-actor';

/**
 * Вход сотрудников и проверка роли на каждом запросе.
 * По умолчанию любой маршрут доступен только OWNER.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const raw = String(req.headers['x-admin-token'] ?? '');
    const initData = String(req.headers['x-telegram-init-data'] ?? '');
    if (!raw && !initData) throw new UnauthorizedException('Требуется вход');

    const expected = process.env.ADMIN_TOKEN;
    const actor = !raw
      ? await this.telegramCashier(String(req.headers['x-tenant'] ?? ''), initData)
      : expected && raw === expected
        ? await this.legacyActor()
        : await this.jwtActor(raw);
    req.adminActor = actor;

    const allowed =
      this.reflector.getAllAndOverride<StaffRole[]>(ADMIN_ROLES_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ]) ?? [StaffRole.OWNER];
    if (!allowed.includes(actor.role)) {
      throw new ForbiddenException('У вашей роли нет доступа к этой функции');
    }
    return true;
  }

  private async legacyActor(): Promise<AdminActorValue> {
    const tenant = await this.prisma.tenant.findUnique({ where: { slug: 'pizzburg' } });
    if (!tenant) throw new UnauthorizedException('Аккаунт заведения не найден');
    const namedOwnerExists = await this.prisma.staffUser.count({
      where: { tenantId: tenant.id, role: StaffRole.OWNER, isActive: true },
    });
    if (namedOwnerExists) {
      throw new UnauthorizedException(
        'Старый общий токен отключён. Войдите под личным логином',
      );
    }
    return {
      id: null,
      tenantId: tenant.id,
      username: 'owner',
      displayName: 'Владелец',
      role: StaffRole.OWNER,
      legacy: true,
    };
  }

  /**
   * Кассир из Telegram (кнопка «Касса» в боте) — та же роль «Кассир», что
   * и вход по логину (Дом, 28.11.2026): одна «Касса» для обоих входов.
   * Личность — подписанный Telegram id, кассир принят админами.
   */
  private async telegramCashier(slug: string, initData: string): Promise<AdminActorValue> {
    const tenant = slug
      ? await this.prisma.tenant.findUnique({ where: { slug }, select: { id: true, settings: true } })
      : null;
    if (!tenant) throw new UnauthorizedException('Откройте «Кассу» кнопкой в боте');
    const botToken = String(((tenant.settings as any) ?? {}).telegram?.botToken ?? '');
    const user = verifyInitData(initData, botToken);
    if (!user) throw new UnauthorizedException('Откройте «Кассу» из бота заново');
    const cashier = await this.prisma.cashier.findUnique({
      where: { tenantId_telegramUserId: { tenantId: tenant.id, telegramUserId: String(user.id) } },
    });
    if (!cashier || cashier.status !== 'ACTIVE') {
      throw new UnauthorizedException(
        cashier?.status === 'PENDING' ? 'Заявка ещё у админов' : 'Нет доступа кассира',
      );
    }
    return {
      id: null,
      tenantId: tenant.id,
      username: `tg:${cashier.telegramUserId}`,
      displayName: cashier.fullName || 'Кассир',
      role: StaffRole.CASHIER,
      legacy: false,
    };
  }

  private async jwtActor(raw: string): Promise<AdminActorValue> {
    let payload: any;
    try {
      payload = await this.jwt.verifyAsync(raw);
    } catch {
      throw new UnauthorizedException('Сессия истекла. Войдите снова');
    }
    if (payload.kind === 'admin-legacy' && payload.tenantId) return this.legacyActor();
    if (payload.kind !== 'admin' || !payload.sub) {
      throw new UnauthorizedException('Неверный тип сессии');
    }
    const user = await this.prisma.staffUser.findUnique({ where: { id: payload.sub } });
    if (
      !user || !user.isActive || user.tenantId !== payload.tenantId ||
      user.sessionVersion !== payload.sessionVersion
    ) {
      throw new UnauthorizedException('Доступ отключён или сессия устарела');
    }
    return {
      id: user.id,
      tenantId: user.tenantId,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      legacy: false,
    };
  }
}
