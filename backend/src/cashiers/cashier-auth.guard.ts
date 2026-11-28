import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { Cashier } from '@prisma/client';
import { verifyInitData } from '../couriers/telegram-init-data';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Вход кассира из Mini App: `X-Tenant` (slug) и `X-Telegram-Init-Data`
 * (подписанные Telegram данные запуска). Пускаем только принятых админами.
 */
export interface CashierActorValue {
  cashier: Cashier;
  tenantId: string;
  tenantSlug: string;
  tenantSettings: unknown;
}

@Injectable()
export class CashierAuthGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const slug = String(req.headers['x-tenant'] ?? '');
    const initData = String(req.headers['x-telegram-init-data'] ?? '');
    if (!slug || !initData) throw new UnauthorizedException('Откройте страницу кнопкой «Касса» в боте');

    const tenant = await this.prisma.tenant.findUnique({
      where: { slug },
      select: { id: true, slug: true, settings: true },
    });
    if (!tenant) throw new UnauthorizedException('Откройте страницу кнопкой «Касса» в боте');
    const botToken = String(((tenant.settings as any) ?? {}).telegram?.botToken ?? '');
    const user = verifyInitData(initData, botToken);
    if (!user) throw new UnauthorizedException('Откройте страницу из бота заново');

    const cashier = await this.prisma.cashier.findUnique({
      where: { tenantId_telegramUserId: { tenantId: tenant.id, telegramUserId: String(user.id) } },
    });
    if (!cashier || cashier.status !== 'ACTIVE') {
      throw new ForbiddenException(
        cashier?.status === 'PENDING'
          ? 'Заявка ещё у админов — дождитесь подтверждения'
          : 'Нет доступа кассира. Обратитесь к администратору',
      );
    }
    req.cashierActor = {
      cashier,
      tenantId: tenant.id,
      tenantSlug: tenant.slug,
      tenantSettings: tenant.settings,
    } satisfies CashierActorValue;
    return true;
  }
}

export const CashierActor = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): CashierActorValue => ctx.switchToHttp().getRequest().cashierActor,
);
