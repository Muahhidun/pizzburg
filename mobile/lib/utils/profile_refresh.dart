import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import '../api/api_client.dart';
import '../i18n/strings.dart';
import '../state/auth.dart';

/// Обновление профиля по жесту «потянуть вниз».
///
/// `RefreshIndicator` ошибку из `onRefresh` не ловит: она уходит в отчёт
/// о сбоях как падение, а человек не видит ничего. Гостю обновлять нечего —
/// запрос без токена всегда вернёт «Нужна авторизация», — поэтому его не
/// шлём. Вошедшему говорим, почему список не обновился.
Future<void> refreshProfile(BuildContext context) async {
  final auth = context.read<AuthState>();
  final messenger = ScaffoldMessenger.of(context);
  if (auth.sessionPending) {
    // Запускались без сети: вход сохранён, профиль ещё не пришёл
    await auth.resumeSession();
    if (auth.sessionPending && messenger.mounted) {
      messenger.showSnackBar(SnackBar(content: Text(S.tryAgainShort)));
    }
    return;
  }
  if (!auth.isAuthenticated) return;
  try {
    await auth.refresh();
  } catch (e) {
    // Вышел из аккаунта, пока шёл запрос, — это уже не ошибка
    if (!messenger.mounted || !auth.isAuthenticated) return;
    messenger.showSnackBar(
      SnackBar(content: Text(e is ApiException ? e.message : S.tryAgainShort)),
    );
  }
}
