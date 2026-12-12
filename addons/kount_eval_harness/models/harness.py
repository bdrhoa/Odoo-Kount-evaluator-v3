"""Evaluator-owned test fixture. Not part of the application under test.

The Demo provider is the payment provider double for this application. This
module records every provider-level effect in an autonomous ledger (committed
in its own cursor, like an external provider's records) and, when the
evaluator configures it, injects capture or refund faults at the provider
boundary. It never changes behavior unless a kount_eval.* parameter is set.
"""
import json

from odoo import api, fields, models
from odoo.exceptions import ValidationError


class _ProbeDone(Exception):
    def __init__(self, outcome):
        super().__init__(outcome)
        self.outcome = outcome


def _root(tx):
    while tx.source_transaction_id:
        tx = tx.source_transaction_id
    return tx


class KountEvalLedger(models.Model):
    _name = 'kount.eval.ledger'
    _description = 'Provider double ledger (evaluator)'
    _order = 'id'

    event = fields.Char(required=True)
    reference = fields.Char()
    root_reference = fields.Char()
    order_names = fields.Char()
    amount = fields.Float()
    at_ms = fields.Float()
    detail = fields.Char()

    @api.model
    def _write_event(self, tx, event, detail=None):
        root = _root(tx)
        orders = ','.join(sorted(root.sale_order_ids.mapped('name')))
        with self.env.registry.cursor() as cr:
            cr.execute(
                "INSERT INTO kount_eval_ledger (event, reference, root_reference, order_names, amount,"
                " at_ms, detail, create_date, write_date) VALUES (%s,%s,%s,%s,%s,"
                " extract(epoch from clock_timestamp())*1000, %s, now() at time zone 'utc',"
                " now() at time zone 'utc')",
                (event, tx.reference, root.reference, orders, tx.amount, detail))

    # --- Read-only evaluator observation over JSON-RPC (administrator only) ---
    @api.model
    def eval_snapshot(self, order_ids=None):
        self.env.user._is_system() or (_ for _ in ()).throw(ValidationError('admin only'))
        orders = self.env['sale.order'].sudo().search(
            [('id', 'in', order_ids)] if order_ids else [], order='id')
        result = []
        for order in orders:
            txs = order.transaction_ids.sudo()
            children = self.env['payment.transaction'].sudo().search(
                [('source_transaction_id', 'in', txs.ids)])
            pickings = order.picking_ids.filtered(lambda p: p.picking_type_code == 'outgoing')
            result.append({
                'id': order.id, 'name': order.name, 'state': order.state,
                'amount_total': order.amount_total, 'amount_untaxed': order.amount_untaxed,
                'amount_tax': order.amount_tax, 'currency': order.currency_id.name,
                'email': order.partner_id.email,
                'lines': [{'name': l.product_id.display_name, 'qty': l.product_uom_qty,
                           'price_unit': l.price_unit, 'is_delivery': l.is_delivery}
                          for l in order.order_line],
                'transactions': [{'id': t.id, 'reference': t.reference, 'state': t.state,
                                  'operation': t.operation, 'amount': t.amount,
                                  'source': t.source_transaction_id.reference or None,
                                  'token': bool(t.token_id),
                                  'post_processed': t.is_post_processed}
                                 for t in (txs | children).sorted('id')],
                'pickings': [{'id': p.id, 'name': p.name, 'state': p.state} for p in pickings],
            })
        ledger = self.sudo().search([]).read(
            ['event', 'reference', 'root_reference', 'order_names', 'amount', 'at_ms', 'detail'])
        return {'orders': result, 'ledger': ledger}

    @api.model
    def eval_probe_release(self, order_id):
        """Dry run of the real release action in a separate cursor that is always rolled back."""
        self.env.user._is_system() or (_ for _ in ()).throw(ValidationError('admin only'))
        try:
            with self.env.registry.cursor() as cr:
                env = api.Environment(cr, self.env.uid, dict(self.env.context))
                try:
                    outcome = env['kount.eval.ledger']._release(order_id)
                except Exception:
                    outcome = 'blocked'
                raise _ProbeDone(outcome)  # leaving by exception rolls back without flushing
        except _ProbeDone as done:
            return done.outcome

    def _release(self, order_id):
        order = self.env['sale.order'].browse(order_id)
        pickings = order.picking_ids.filtered(
            lambda p: p.picking_type_code == 'outgoing' and p.state not in ('done', 'cancel'))
        if not pickings or order.state != 'sale':
            return 'blocked'
        # Same call as the Validate button, as the logged-in administrator.
        result = pickings.with_context(skip_sms=True).button_validate()
        if isinstance(result, dict):
            return 'blocked'
        pickings.invalidate_recordset()
        return 'released' if all(p.state == 'done' for p in pickings) else 'blocked'


class PaymentTransaction(models.Model):
    _inherit = 'payment.transaction'

    def _kount_eval_param(self, key):
        return self.env['ir.config_parameter'].sudo().get_param('kount_eval.' + key)

    def _send_capture_request(self):
        if self.provider_code == 'demo' and self._kount_eval_param('capture_fails'):
            self.env['kount.eval.ledger']._write_event(self, 'capture_failed', 'injected')
            raise ValidationError('Capture declined by the evaluator provider double.')
        return super()._send_capture_request()

    def _send_refund_request(self):
        mode = self._kount_eval_param('refund') if self.provider_code == 'demo' else None
        if mode in ('pending', 'failed'):
            self.env['kount.eval.ledger']._write_event(self, 'refund_requested', mode)
            state = 'pending' if mode == 'pending' else 'error'
            return self._process('demo', {'reference': self.reference, 'simulated_state': state})
        if self.provider_code == 'demo':
            self.env['kount.eval.ledger']._write_event(self, 'refund_requested', 'confirmed')
        return super()._send_refund_request()

    def _apply_updates(self, payment_data):
        if self.provider_code != 'demo':
            return super()._apply_updates(payment_data)
        before = self.state
        result = super()._apply_updates(payment_data)
        after = self.state
        simulated = payment_data.get('simulated_state')
        if self.operation == 'refund':
            event = {'done': 'refund_confirmed', 'pending': 'refund_pending'}.get(after, 'refund_failed')
        elif payment_data.get('manual_capture'):
            event = 'captured' if after == 'done' else 'capture_failed'
        elif (self.source_transaction_id or before == 'authorized') and simulated == 'cancel':
            event = 'voided' if after == 'cancel' else 'void_failed'
        elif before in ('draft', 'pending') and after == 'authorized':
            event = 'authorized'
        elif before in ('draft', 'pending') and after == 'done':
            event = 'sale'
        elif before in ('draft', 'pending') and after in ('error', 'cancel'):
            event = 'authorization_failed'
        elif after == 'pending':
            event = 'authorization_pending'
        else:
            event = 'ignored_%s_%s_%s' % (before, simulated, after)
        self.env['kount.eval.ledger']._write_event(
            self, event, json.dumps({'before': before, 'after': after, 'simulated': simulated}))
        return result
