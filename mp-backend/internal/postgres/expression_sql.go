package postgres

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"mpcrm/internal/core/expressions/formula"
)

func isDivisionByZero(err error) bool {
	var cause *pgconn.PgError
	return errors.As(err, &cause) && cause.Code == "22012"
}

// STABLE prevents the planner from evaluating a constant zero denominator
// before CASE selects a branch. One exact guard digit via div() avoids
// rounding twice when PostgreSQL chooses the quotient's scale.
func reconcileExpressionSQL(ctx context.Context, tx pgx.Tx) error {
	digits := formula.DivisionScale + 1
	_, err := tx.Exec(ctx, fmt.Sprintf(`CREATE OR REPLACE FUNCTION mpcrm_records.decimal_divide(numeric,numeric)
 RETURNS numeric LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path=pg_catalog AS $$
 BEGIN
  RETURN round(div(coalesce($1,0)*1e%d,coalesce($2,0))*1e-%d,%d);
 END;
 $$;
 CREATE OR REPLACE FUNCTION mpcrm_records.decimal_product(product numeric,base numeric,exponent numeric,projecting boolean)
 RETURNS numeric LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
 BEGIN
  IF exponent NOT BETWEEN 0 AND %d OR exponent <> trunc(exponent) THEN RETURN NULL; END IF;
  WHILE exponent > 0 LOOP
   IF mod(exponent,2)=1 THEN product:=trim_scale(product*base); END IF;
   exponent:=div(exponent,2);
   IF exponent>0 THEN base:=trim_scale(base*base); END IF;
   IF length(abs(product)::text)>%d OR (exponent>0 AND length(abs(base)::text)>%d) THEN
    IF projecting THEN RETURN 'NaN'::numeric; END IF;
    RAISE numeric_value_out_of_range USING MESSAGE='formula product too large';
   END IF;
  END LOOP;
  RETURN product;
 END;
 $$`, digits, digits, formula.DivisionScale, formula.MaxExponent, formula.MaxProductLength, formula.MaxProductLength))
	return err
}

// Both catalog computations and ad hoc Fx use this numeric domain.
func binaryFormulaSQL(op, a, b string, projecting bool) (string, string) {
	switch op {
	case "*":
		return fmt.Sprintf("mpcrm_records.decimal_product(COALESCE(%s,0),COALESCE(%s,0),1,%t)", a, b, projecting), "decimal"
	case "+", "-":
		return "(COALESCE(" + a + ",0) " + op + " COALESCE(" + b + ",0))", "decimal"
	case "/":
		return "mpcrm_records.decimal_divide(" + a + "," + b + ")", "decimal"
	default:
		return "(" + comparisonSQL(op, operand{sql: a, kind: "decimal"}, operand{sql: b, kind: "decimal"}) + ")", "boolean"
	}
}

func chooseSQL(condition, yes, no string) string {
	return "(CASE WHEN " + condition + " THEN " + yes + " ELSE " + no + " END)"
}

func sameCurrencySQL(a, b string) string {
	return `(SELECT CASE WHEN code IS NOT NULL AND other IS NOT NULL THEN code COLLATE "C" ~ '^[A-Z]{3}$' AND code COLLATE "C" = other END FROM (VALUES ((` + a + `)::text,(` + b + `)::text)) AS codes(code,other))`
}
