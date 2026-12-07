import { FieldInputError, type FieldContext, type FieldHandler } from '../contracts';
import { passwordRequirementIssue } from '@core/auth/password-policy';
export class TextHandler implements FieldHandler {
  toInput(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }
  fromInput(value: string | boolean, context: FieldContext): string {
    if (typeof value !== 'string') throw new FieldInputError('invalidText');
    if (context.field.config['inputType'] === 'email') {
      value = value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new FieldInputError('invalidEmail');
    }
    const min = context.field.config['minLength'];
    const max = context.field.config['maxLength'];
    if (context.field.config['inputType'] === 'password') {
      const issue = passwordRequirementIssue(
        value,
        typeof min === 'number' ? min : 0,
        typeof max === 'number' ? max : Infinity,
      );
      if (issue === 'invalidUnicode') throw new FieldInputError('formsPasswordInvalidCharacter');
      if (issue) throw new FieldInputError('invalidLength');
      return value;
    }
    if (typeof min === 'number' && value.length < min) throw new FieldInputError('invalidLength');
    if (typeof max === 'number' && value.length > max) throw new FieldInputError('invalidLength');
    return value;
  }
  format(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }
}
