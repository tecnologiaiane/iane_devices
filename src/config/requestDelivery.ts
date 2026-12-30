import { maskCpf } from '../utils/privacy';

export const deliveryLimits = { employeeName: 160, position: 120, department: 120, notes: 1500 } as const;

type DeliveryField = keyof typeof deliveryLimits | 'cpf' | 'deliveryDate' | 'isNewLine' | 'lineId';

export function maskDeliveryCpf(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  if (/^\d{3}\.\*{3}\.\*{2}-\d{2}$/.test(value)) return value;
  const digits = value.replace(/\D/g, '');
  return digits.length === 11 ? maskCpf(digits) : '***';
}

export function parseDeliveryCpf(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^(?:\d{11}|\d{3}\.\d{3}\.\d{3}-\d{2})$/.test(value.trim())) return;
  const digits = value.replace(/\D/g, '');
  if (/^(\d)\1{10}$/.test(digits)) return;
  for (const length of [9, 10]) {
    const sum = [...digits.slice(0, length)].reduce((total, digit, index) => total + Number(digit) * (length + 1 - index), 0);
    if (Number(digits[length]) !== ((sum * 10) % 11) % 10) return;
  }
  return digits;
}

export function validateDeliveryFields(fields: Partial<Record<DeliveryField, unknown>>) {
  const errors: Partial<Record<DeliveryField, string>> = {};
  for (const [field, label] of [['employeeName', 'nome do funcionário'], ['position', 'cargo'], ['department', 'departamento']] as const) {
    const value = fields[field];
    if (typeof value !== 'string' || !value.trim() || value.trim().length > deliveryLimits[field] || value.includes('\0')) {
      errors[field] = `Informe ${label} com até ${deliveryLimits[field]} caracteres.`;
    }
  }
  if (!parseDeliveryCpf(fields.cpf)) errors.cpf = 'Informe um CPF válido.';
  const date = typeof fields.deliveryDate === 'string' ? fields.deliveryDate : '';
  const parsed = new Date(date + 'T00:00:00.000Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    errors.deliveryDate = 'Informe uma data de entrega válida.';
  }
  if (fields.isNewLine !== 'Sim' && fields.isNewLine !== 'Não') errors.isNewLine = 'Informe se a linha será nova.';
  if (fields.isNewLine === 'Não' && (typeof fields.lineId !== 'string' || !fields.lineId.trim())) {
    errors.lineId = 'Selecione uma linha disponível.';
  }
  const notes = fields.notes;
  if (notes != null && (typeof notes !== 'string' || notes.trim().length > deliveryLimits.notes || notes.includes('\0'))) {
    errors.notes = 'Informe observações de até 1500 caracteres.';
  }
  return errors;
}
