function sanitizeErrorText(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  if (/^<!doctype\b|^<html\b|^<head\b|^<body\b/i.test(trimmed)) {
    return '';
  }
  return trimmed.length > 180 ? `${trimmed.slice(0, 177)}...` : trimmed;
}

export function formatDriveApiError(status, rawText = '') {
  let apiMessage = '';
  let reason = '';

  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      apiMessage = sanitizeErrorText(parsed?.error?.message || parsed?.error_description || '');
      reason = parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || '';
    } catch {
      apiMessage = sanitizeErrorText(rawText);
    }
  }

  const combined = `${reason} ${apiMessage}`.toLowerCase();

  if (status === 400) {
    return `Permintaan ke Google Drive tidak valid (400)${apiMessage ? `: ${apiMessage}` : '.'}`;
  }

  if (status === 401) {
    return 'Sesi Google Drive berakhir atau tidak valid. Silakan masuk ulang dengan Google.';
  }

  if (status === 403) {
    if (
      reason === 'accessNotConfigured' ||
      combined.includes('has not been used in project') ||
      combined.includes('is disabled')
    ) {
      return 'Google Drive API belum diaktifkan di project Google Cloud. Aktifkan Google Drive API lalu coba lagi.';
    }
    if (
      reason === 'insufficientPermissions' ||
      combined.includes('insufficient') ||
      combined.includes('permission') ||
      combined.includes('scope')
    ) {
      return 'Izin akses Google Drive (appDataFolder) belum diberikan. Pastikan mencentang izin Google Drive saat login.';
    }
    if (reason === 'storageQuotaExceeded') {
      return 'Penyimpanan Google Drive penuh. Kosongkan ruang Drive Anda lalu coba lagi.';
    }
    if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || reason === 'quotaExceeded') {
      return 'Batas permintaan Google Drive terlampaui. Tunggu beberapa saat lalu coba lagi.';
    }
    return `Akses Google Drive ditolak (403)${apiMessage ? `: ${apiMessage}` : '. Periksa izin Drive atau konfigurasi Google Cloud.'}`;
  }

  if (status === 404) {
    return 'Data atau file di Google Drive tidak ditemukan (404).';
  }

  if (status === 429) {
    return 'Terlalu banyak permintaan ke Google Drive (429). Tunggu beberapa saat lalu coba lagi.';
  }

  if (status >= 500 && status <= 599) {
    return `Server Google Drive sedang bermasalah (${status}). Coba lagi beberapa saat.`;
  }

  return `Google Drive API error (${status})${apiMessage ? `: ${apiMessage}` : ''}`;
}

export function formatGisError(err) {
  if (err?.type === 'popup_closed') {
    return 'Popup login Google ditutup sebelum selesai.';
  }
  if (err?.type === 'popup_failed_to_open') {
    return 'Popup login Google diblokir browser. Izinkan popup untuk situs ini lalu coba lagi.';
  }
  return err?.message || err?.type || 'Google Sign-In dibatalkan.';
}
